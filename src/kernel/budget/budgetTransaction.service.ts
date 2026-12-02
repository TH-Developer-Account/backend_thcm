// kernel/budget/budgetTransaction.service.ts
//
// Money-movement core of the budget commit/replenish feature. Lives under
// kernel/ (a peer of kernel/workflow/) rather than under modules/map/,
// because it's shared by both EPC and Handouts — same reasoning
// workflowSubject.helper.ts already follows for the workflow engine itself.
//
// Each exported function opens its OWN prisma.$transaction. They are never
// called from inside the approval/outcome transaction that triggers them —
// kernel/workflow/workflowSubject.helper.ts's postFinalApprovalHooks and
// epc.controller.ts's updateEventProposalOutcome both call into this file
// strictly AFTER their own transaction has committed (same discipline
// crfOrder.services.ts's Shopify calls already follow). The caller is
// expected to catch and log any error from these functions rather than let
// it fail an already-committed approval/outcome — see commitBudget's return
// shape below for the one failure mode that's meant to be reported back
// rather than thrown.
//
// Pattern: BudgetTransaction is an append-only ledger (source of truth for
// "how much is currently committed against subject X"); BudgetMaster.
// mapCommittedAmount is a fast-read running-total CACHE of that ledger,
// kept in sync transactionally alongside every ledger write. Never write to
// mapCommittedAmount without also writing the matching ledger row in the
// same transaction, or the two will drift.

import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import {
  Prisma,
  WorkflowSubjectType,
  BudgetTransactionType,
} from "../../prisma/generated/prisma/client";

export type CommitBudgetResult =
  | { budgetCommitFailed: false }
  | { budgetCommitFailed: true; reason: string };

// ─────────────────────────────────────────────────────────────────────────────
// commitBudget
//
// Commits `amount` against `budgetMasterId` for the given subject. Takes an
// explicit amount rather than inferring one, so the same function serves
// both the initial post-approval commit (full EPF/handout amount) and a
// later deviation's delta commit (just the increase) — the caller decides
// what amount this particular call represents; this function only knows
// how to move it safely.
//
// Availability check: sapTotalAmount - mapCommittedAmount >= amount. Done as
// one raw UPDATE ... WHERE ... RETURNING rather than a read-then-write,
// because Prisma's query builder can't express a same-row column-to-column
// comparison ("only increment if the remaining headroom covers this
// amount") as a single atomic statement — a read-then-write here would let
// two concurrent commits against the same budget each pass their own check
// before either writes, together over-committing past the ceiling. This is
// the one place in the feature where that race has real financial
// consequences, so it's the one place raw SQL is used instead of the usual
// tx.budgetMaster.update.
//
// On insufficient budget: returns { budgetCommitFailed: true } rather than
// throwing — same handled-failure-flag shape as stockCheckFailed/
// orderPlacementFailed elsewhere in the hook chain, so the caller can
// surface it as a toast without the approval/outcome itself failing.
// ─────────────────────────────────────────────────────────────────────────────

export async function commitBudget(params: {
  budgetMasterId: string;
  subjectType: WorkflowSubjectType;
  subjectId: string;
  amount: Prisma.Decimal | number;
  actorId?: string | null;
}): Promise<CommitBudgetResult> {
  const { budgetMasterId, subjectType, subjectId, amount, actorId } = params;

  return prisma.$transaction(async (tx) => {
    const updated = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      UPDATE "BudgetMaster"
      SET "mapCommittedAmount" = "mapCommittedAmount" + ${amount}
      WHERE id = ${budgetMasterId}
        AND "sapTotalAmount" - "mapCommittedAmount" >= ${amount}
      RETURNING id
    `);

    // Also covers a budgetMasterId that doesn't exist at all (the FK on
    // EventProposal/HandoutRequest guards against this in practice, but a
    // zero-row result reads the same either way — "this commit cannot be
    // applied right now").
    if (updated.length === 0) {
      return {
        budgetCommitFailed: true,
        reason: "Insufficient available budget",
      };
    }

    await tx.budgetTransaction.create({
      data: {
        budgetMasterId,
        subjectType,
        subjectId,
        type: BudgetTransactionType.COMMIT,
        amount,
        actorId: actorId ?? null,
      },
    });

    return { budgetCommitFailed: false };
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// computeAvailableAmount
//
// Pure formula: sapTotalAmount - mapCommittedAmount. Factored out because
// getAvailableBudget and getBudgetSummary below both need exactly this
// number from data they've each already fetched themselves (one row vs. a
// batch) — each inlining its own `.minus()` meant the same formula lived in
// two places and could silently drift if "available" was ever redefined.
// This never touches the database; callers own the fetch.
// ─────────────────────────────────────────────────────────────────────────────

export function computeAvailableAmount(
  sapTotalAmount: Prisma.Decimal,
  mapCommittedAmount: Prisma.Decimal,
): Prisma.Decimal {
  return sapTotalAmount.minus(mapCommittedAmount);
}

// ─────────────────────────────────────────────────────────────────────────────
// getAvailableBudget
//
// Read-only snapshot of a BudgetMaster's current headroom — the exact same
// sapTotalAmount - mapCommittedAmount arithmetic commitBudget's atomic
// check above uses (via computeAvailableAmount), so a pre-save ADVISORY
// check never duplicates (and risks drifting from) that formula.
//
// Used by epf.controller.ts's createEPF/updateEPF to block an EPF from
// being SUBMITTED when its tataHitachiPoAmount already exceeds what's
// currently available — before anything is actually committed. This is
// deliberately NOT the authoritative check: it's a plain read with no row
// lock, so a concurrent commit can still change the real number between
// this read and whenever an approval later calls commitBudget. That's
// fine — this function only exists to stop an obviously-over-budget EPF
// from ever being submitted; the one check that must never race is
// commitBudget's own atomic UPDATE ... WHERE ... RETURNING above.
// ─────────────────────────────────────────────────────────────────────────────

export async function getAvailableBudget(
  budgetMasterId: string,
): Promise<Prisma.Decimal> {
  const budget = await prisma.budgetMaster.findUnique({
    where: { id: budgetMasterId },
    select: { sapTotalAmount: true, mapCommittedAmount: true },
  });

  if (!budget) {
    throw new ApiError(404, "Budget not found");
  }

  return computeAvailableAmount(
    budget.sapTotalAmount,
    budget.mapCommittedAmount,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// markAllocated
//
// Called when an event/handout outcome resolves to "it happened" (EPC
// CONDUCTED). Stamps allocatedAt on every still-unallocated COMMIT ledger
// row for this subject — not just one — so a subject with multiple commits
// (an initial approval plus one or more deviation deltas) gets all of them
// allocated together, without the caller needing to track how much that
// totals to.
//
// Deliberately does NOT touch BudgetMaster.mapCommittedAmount: "allocated"
// is a relabeling of money that's already committed (the paid/disbursed
// subset of it), not a new movement — mapAllocatedAmount is read elsewhere
// as sum(amount) where type=COMMIT and allocatedAt is not null, derived
// from this same ledger rather than cached separately (see
// ALLOCATED_COMMIT_FILTER, getBudgetSummary and getAllocatedAmounts below —
// this comment is the one place that states the rule itself).
//
// A single updateMany is already one atomic statement, so this doesn't need
// its own $transaction wrapper on top of it.
// ─────────────────────────────────────────────────────────────────────────────

export async function markAllocated(params: {
  subjectType: WorkflowSubjectType;
  subjectId: string;
}): Promise<void> {
  const { subjectType, subjectId } = params;

  await prisma.budgetTransaction.updateMany({
    where: {
      subjectType,
      subjectId,
      type: BudgetTransactionType.COMMIT,
      allocatedAt: null,
    },
    data: { allocatedAt: new Date() },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// replenishBudget
//
// Called when an event/handout outcome resolves to "it didn't happen" (EPC
// CANCELLED). Takes no amount parameter — it computes how much to give back
// itself, from the ledger: for each budgetMasterId this subject has
// unallocated COMMIT rows against, net = (sum of those COMMIT amounts) -
// (sum of REPLENISH amounts already recorded for this subject against that
// same budgetMasterId). Only the net is replenished.
//
// This makes the function naturally idempotent: call it twice and the
// second call's own net comes out to 0 (the first call's REPLENISH row now
// offsets the COMMIT rows it was computed from), so it's a safe no-op
// rather than double-crediting the budget back.
//
// Allocated COMMIT rows are excluded from the sum entirely — once money is
// allocated (paid out) it isn't given back by a cancellation. In practice
// this can't currently happen for EVENT_PROPOSAL: updateEventProposalOutcome
// only allows CONDUCTED or CANCELLED from an APPROVED proposal, and once set
// the proposal is no longer APPROVED, so the same subject can never receive
// both a markAllocated and a replenishBudget call. Excluding allocated rows
// here anyway keeps the function correct even if that invariant is ever
// relaxed or a different subject type doesn't enforce it the same way.
// ─────────────────────────────────────────────────────────────────────────────

export async function replenishBudget(params: {
  subjectType: WorkflowSubjectType;
  subjectId: string;
  actorId?: string | null;
}): Promise<void> {
  const { subjectType, subjectId, actorId } = params;

  await prisma.$transaction(async (tx) => {
    const committedGroups = await tx.budgetTransaction.groupBy({
      by: ["budgetMasterId"],
      where: {
        subjectType,
        subjectId,
        type: BudgetTransactionType.COMMIT,
        allocatedAt: null,
      },
      _sum: { amount: true },
    });

    if (committedGroups.length === 0) return;

    const replenishedGroups = await tx.budgetTransaction.groupBy({
      by: ["budgetMasterId"],
      where: {
        subjectType,
        subjectId,
        type: BudgetTransactionType.REPLENISH,
      },
      _sum: { amount: true },
    });

    const replenishedByBudget = new Map(
      replenishedGroups.map((g) => [
        g.budgetMasterId,
        g._sum.amount ?? new Prisma.Decimal(0),
      ]),
    );

    for (const group of committedGroups) {
      const committed = group._sum.amount ?? new Prisma.Decimal(0);
      const alreadyReplenished =
        replenishedByBudget.get(group.budgetMasterId) ?? new Prisma.Decimal(0);
      const net = committed.minus(alreadyReplenished);

      if (net.lessThanOrEqualTo(0)) continue; // already fully replenished

      await tx.budgetMaster.update({
        where: { id: group.budgetMasterId },
        data: { mapCommittedAmount: { decrement: net } },
      });

      await tx.budgetTransaction.create({
        data: {
          budgetMasterId: group.budgetMasterId,
          subjectType,
          subjectId,
          type: BudgetTransactionType.REPLENISH,
          amount: net,
          actorId: actorId ?? null,
        },
      });
    }
  });
}

// What counts as "allocated": a COMMIT ledger row that's been stamped by
// markAllocated above. Shared by getBudgetSummary (one budget, below) and
// getAllocatedAmounts (every budget at once, for the Masters admin screen)
// so the definition only has to change in one place if it's ever revised.
const ALLOCATED_COMMIT_FILTER = {
  type: BudgetTransactionType.COMMIT,
  allocatedAt: { not: null },
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// getBudgetSummary
//
// Read-only MAP-calculated figures for ONE budget, for display (the EPF/
// Handout "Budget Summary" panels) — not a financial write path, so unlike
// commitBudget/replenishBudget above this doesn't need its own transaction.
//
// Replaces the old live SAP OData budget lookup (getBudgetOData, removed
// from masterData.controller.ts): that call used to hit SAP directly on
// every form load. Now that SAP's figures are pulled once a year into
// BudgetMaster.sap*Amount (see schema.prisma), the only two numbers that
// still need computing at read time are:
//
//   availableBudget = sapTotalAmount - mapCommittedAmount  (computeAvailableAmount)
//   allotedBudget   = sum(BudgetTransaction.amount where type = COMMIT
//                         and allocatedAt is not null, for this budget)
//
// Returns null for an unknown budgetMasterId so the caller can 404 rather
// than surface a zeroed-out budget.
// ─────────────────────────────────────────────────────────────────────────────

export type BudgetSummary = {
  annualBudget: number;
  availableBudget: number;
  allotedBudget: number;
};

export async function getBudgetSummary(
  budgetMasterId: string,
): Promise<BudgetSummary | null> {
  const [budgetMaster, allocated] = await Promise.all([
    prisma.budgetMaster.findUnique({
      where: { id: budgetMasterId },
      select: { sapTotalAmount: true, mapCommittedAmount: true },
    }),
    prisma.budgetTransaction.aggregate({
      where: { budgetMasterId, ...ALLOCATED_COMMIT_FILTER },
      _sum: { amount: true },
    }),
  ]);

  if (!budgetMaster) return null;

  const availableBudget = computeAvailableAmount(
    budgetMaster.sapTotalAmount,
    budgetMaster.mapCommittedAmount,
  );
  const allotedBudget = allocated._sum.amount ?? new Prisma.Decimal(0);

  return {
    annualBudget: budgetMaster.sapTotalAmount.toNumber(),
    availableBudget: availableBudget.toNumber(),
    allotedBudget: allotedBudget.toNumber(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// getAllocatedAmounts  ✅ NEW
//
// The same "allocated" figure getBudgetSummary computes for one budget
// above, batched across every BudgetMaster row at once — for the Masters
// admin screen's SAP-vs-MAP comparison (masterData.controller.ts's
// getMasterData), which needs every row's figure in a single request
// rather than one aggregate query per row. Parameter-free so it can run in
// the same Promise.all as getMasterData's other reads, instead of waiting
// on budgetMasters' ids first.
// ─────────────────────────────────────────────────────────────────────────────

export async function getAllocatedAmounts(): Promise<
  Map<string, Prisma.Decimal>
> {
  const groups = await prisma.budgetTransaction.groupBy({
    by: ["budgetMasterId"],
    where: ALLOCATED_COMMIT_FILTER,
    _sum: { amount: true },
  });

  return new Map(
    groups.map((g) => [
      g.budgetMasterId,
      g._sum.amount ?? new Prisma.Decimal(0),
    ]),
  );
}
