// kernel/budget/budgetSapSync.service.ts
//
// Annual SAP pull for ONE BudgetMaster row, triggered manually from the
// Masters admin screen's Budget Master detail header ("Pull from SAP") —
// NOT a live call on every read. Replaces the old getBudgetOData, which
// just forwarded SAP's raw response straight to the browser with no field
// mapping at all (see masterData.controller.ts's removed-function comment).
//
// Kept separate from budgetTransaction.service.ts: that file owns the
// commit/replenish LEDGER (money MAP has moved); this one owns talking to
// SAP and writing the sap*Amount SNAPSHOT columns — a different concern
// that happens to write to the same table.
//
// Field mapping (confirmed against a real ZSTR_BUDGET_APISet response,
// 2026-12-02 — BudgetCode P1SMN1380105, Budget 2,500,000.00, Commitment
// 0.00, Allocated 1,837,618.38, Available 662,381.62):
//
//   SAP Budget      -> sapTotalAmount
//   SAP Commitment  -> sapCommittedAmount
//   SAP Allocated   -> sapAllocatedAmount
//   SAP Available   -> sapAvailableAmount
//   SAP Annual      -> NOT stored. The sample's own arithmetic shows it's
//                      redundant: Annual = Commitment + Allocated
//                      (0.00 + 1,837,618.38 = 1,837,618.38) and
//                      Available = Budget - Annual (2,500,000.00 -
//                      1,837,618.38 = 662,381.62) — both already captured
//                      by the four fields above.
//
// ⚠️ UNVERIFIED: the sample response came back as Atom/XML despite
// Accept: application/json (shared/utils/odata.ts's fetchOData sends that
// header already, same as the working GR/Invoice feeds — this entity set
// just didn't honor it). $format=json below is the standard SAP Gateway
// fix for that, but it hasn't been confirmed live. If a real pull still
// comes back as XML, fetchOData/unwrapODataResults (JSON-only) won't work
// here and this needs its own XML-parsing fetch instead.

import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { fetchOData, unwrapODataResults } from "@shared/utils/odata";
import { Prisma } from "../../prisma/generated/prisma/client";

const BUDGET_ENTITY_SET = "ZSTR_BUDGET_APISet";

// SAP_TH_BUDGET_BASE_URL / _USERNAME / _PASSWORD — new env vars, kept
// separate from SAP_TH_GR/SAP_TH_INV's since this hasn't been confirmed to
// be the same S4 client/credentials as those feeds (the old getBudgetOData
// pointed at th-s4-qas-ad.tatahitachi.co.in:8001 with its own QAS-only
// username/password, not shared with any other integration in this repo).
const BUDGET_ENV_PREFIX = "SAP_TH_BUDGET";
const BUDGET_SAP_CLIENT = process.env.SAP_TH_BUDGET_CLIENT ?? "635";

function buildBudgetUrl(budgetCode: string): string {
  const baseUrl = process.env[`${BUDGET_ENV_PREFIX}_BASE_URL`];
  if (!baseUrl) {
    throw new ApiError(500, `${BUDGET_ENV_PREFIX}_BASE_URL must be configured`);
  }

  const filter = encodeURIComponent(`BudgetCode eq '${budgetCode}'`);
  return `${baseUrl}/${BUDGET_ENTITY_SET}?$filter=${filter}&sap-client=${BUDGET_SAP_CLIENT}&$format=json`;
}

type RawSapBudgetRow = {
  BudgetCode?: string;
  Budget?: string | number;
  Commitment?: string | number;
  Allocated?: string | number;
  Available?: string | number;
  // Annual intentionally not read — see file header comment.
};

function toDecimal(v: unknown, fieldLabel: string): Prisma.Decimal {
  if (v === undefined || v === null || v === "") {
    throw new ApiError(502, `SAP response did not include ${fieldLabel}`);
  }
  return new Prisma.Decimal(String(v));
}

/**
 * Looks up the budget's own code, pulls its current figures from SAP by
 * that code, and overwrites its four sap*Amount columns. Takes our
 * internal id (not the code) so the caller — the Masters admin screen,
 * which already has the row open — doesn't need to separately track or
 * pass the code; this resolves it from the id instead.
 */
export async function pullBudgetFromSap(budgetMasterId: string): Promise<void> {
  const budget = await prisma.budgetMaster.findUnique({
    where: { id: budgetMasterId },
    select: { id: true, code: true },
  });

  if (!budget) {
    throw new ApiError(404, "Budget not found");
  }
  if (!budget.code) {
    throw new ApiError(400, "This budget has no code to pull from SAP with");
  }

  const data = await fetchOData(buildBudgetUrl(budget.code), BUDGET_ENV_PREFIX);
  const rows = unwrapODataResults(data) as RawSapBudgetRow[];
  const row = rows[0];

  if (!row) {
    throw new ApiError(404, `SAP returned no budget for code ${budget.code}`);
  }

  await prisma.budgetMaster.update({
    where: { id: budgetMasterId },
    data: {
      sapTotalAmount: toDecimal(row.Budget, "Budget"),
      sapCommittedAmount: toDecimal(row.Commitment, "Commitment"),
      sapAllocatedAmount: toDecimal(row.Allocated, "Allocated"),
      sapAvailableAmount: toDecimal(row.Available, "Available"),
    },
  });
}
