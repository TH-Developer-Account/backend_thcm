// src/helpers/workflowSubject.helper.ts
//
// WorkflowInstance and ActivityLog are generic — they route/log against a
// `subjectType` + `subjectId` pair rather than an app-specific foreign key
// (e.g. eventProposalId). This file is the single place that knows how to
// turn that pair back into a real row.
//
// Why a strategy map instead of a switch statement:
//   Adding a new app's subject type means adding one entry below — no
//   existing branch is touched, no existing call site changes. A switch
//   statement buries that same addition inside conditional logic that
//   grows with every app.
//
// Why two functions instead of one:
//   Most call sites (ownership guards, "does this even exist" checks)
//   only need a single field and shouldn't pay for a full include. The
//   few read endpoints that need the hydrated object call the other one.
//   Collapsing both into one "fetch everything" function would force
//   every guard clause to over-fetch.

import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { activeWorkflowInclude } from "@shared/utils/contants";
import { notifyGuestOfClarification } from "@medi-claim/mediclaim.helper";
import { computeFactoryAuditClassification } from "@factoryAudit/factoryAudit.helper";
import { runEventProposalFinalApprovalHooks } from "@map/crf/services/crfOrder.services";
import { notifyCppApproved } from "@cpp/cpp.mail";
// NOTE: path alias guessed by analogy with the CRF import directly above —
// handoutsDecision.services.ts's own imports are all relative (there is no
// existing cross-module import of this file to copy an alias from). Adjust
// to whatever your tsconfig actually maps the Handouts module to.
import { runHandoutFinalApprovalHook } from "@modules/handouts/handoutsDecision.services";

import {
	Prisma,
	WorkflowSubjectType,
	WorkflowStatus,
	ApprovalStatus,
	StageStatus,
} from "../../prisma/generated/prisma/client";
import { sendReportMail } from "@dealerAudit/dealerAuditReport.service";
import logger from "@shared/utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
// getSubjectOwnerId
//
// Returns just the owning user id for a subject — the field every
// ownership/permission guard actually needs. Cheap `select`, no relations.
//
// EVENT_PROPOSAL          → EventProposal.created_by_id
// DEALER_AUDIT_INSTANCE   → DealerAuditInstance.reviewerId, who sends the
//   audit for approval.
// FACTORY_AUDIT_INSTANCE  → FactoryAuditInstance.createdByUserId — the vendor
//   (Supplier) being audited has no User/login of its own, so there's no
//   natural single "owner" the way EVENT_PROPOSAL/VENDOR_ONBOARDING have one.
//   The Admin/QA Head who scheduled the audit fills this role instead. Real
//   Factory Audit access control is role/assignment-based (AuditAssignment,
//   Profile), not ownership-based — this resolver exists purely so a generic
//   ownership guard never silently 404s if it's ever called against this
//   subject type, not because "created it" is the actual permission model.
// ─────────────────────────────────────────────────────────────────────────────

const ownerIdResolvers: Record<
	WorkflowSubjectType,
	(subjectId: string) => Promise<string | null>
> = {
	EVENT_PROPOSAL: async (subjectId) => {
		const epc = await prisma.eventProposal.findUnique({
			where: { id: subjectId },
			select: { created_by_id: true },
		});
		return epc?.created_by_id ?? null;
	},
	VENDOR_ONBOARDING: async (subjectId) => {
		const onboarding = await prisma.vendorOnboarding.findUnique({
			where: { id: subjectId },
			select: { initiatedById: true },
		});
		return onboarding?.initiatedById ?? null;
	},

	MEDICAL_CLAIM: async (subjectId) => {
		const claim = await prisma.medicalClaim.findUnique({
			where: { id: subjectId },
			select: { initiatedById: true },
		});
		return claim?.initiatedById ?? null;
	},

	// The reviewer proposes the approval workflow, so anything an approver
	// sends back goes to the reviewer.
	DEALER_AUDIT_INSTANCE: async (subjectId) => {
		const audit = await prisma.dealerAuditInstance.findUnique({
			where: { id: subjectId },
			select: { reviewerId: true },
		});
		return audit?.reviewerId ?? null;
	},

	FACTORY_AUDIT_INSTANCE: async (subjectId) => {
		const audit = await prisma.factoryAuditInstance.findUnique({
			where: { id: subjectId },
			select: { createdByUserId: true },
		});
		return audit?.createdByUserId ?? null;
	},

	CPP_REQUEST: async (subjectId) => {
		const row = await prisma.cppRequest.findUnique({
			where: { id: subjectId },
			select: { initiatedById: true },
		});
		return row?.initiatedById ?? null;
	},
	HANDOUT_REQUEST: async (subjectId) => {
		const handout = await prisma.handoutRequest.findUnique({
			where: { id: subjectId },
			select: { requestedById: true },
		});
		return handout?.requestedById ?? null;
	},
};

export async function getSubjectOwnerId(
	subjectType: WorkflowSubjectType,
	subjectId: string,
): Promise<string> {
	const resolver = ownerIdResolvers[subjectType];
	if (!resolver) {
		throw new ApiError(400, `Unknown workflow subject type "${subjectType}"`);
	}

	const ownerId = await resolver(subjectId);
	if (!ownerId) {
		throw new ApiError(404, `${subjectType} not found for id "${subjectId}"`);
	}

	return ownerId;
}

// ─────────────────────────────────────────────────────────────────────────────
// findSubjectById
//
// Returns the full subject record, loosely typed. Used by read endpoints
// that flatten the subject + its active workflow into one response, the
// way getEventProposalById does today.
//
// Loosely typed by design (Promise<Record<string, unknown> | null>) per
// the generic-version decision — callers that need compile-time field
// access should narrow with the subjectType they already know they asked
// for, rather than this helper carrying per-app return-type overloads.
// ─────────────────────────────────────────────────────────────────────────────

const subjectResolvers: Record<
	WorkflowSubjectType,
	(subjectId: string) => Promise<Record<string, unknown> | null>
> = {
	EVENT_PROPOSAL: (subjectId) =>
		prisma.eventProposal.findUnique({ where: { id: subjectId } }),

	VENDOR_ONBOARDING: (subjectId) =>
		prisma.vendorOnboarding.findUnique({ where: { id: subjectId } }),

	MEDICAL_CLAIM: (subjectId) =>
		prisma.medicalClaim.findUnique({ where: { id: subjectId } }),

	DEALER_AUDIT_INSTANCE: (subjectId) =>
		prisma.dealerAuditInstance.findUnique({ where: { id: subjectId } }),

	FACTORY_AUDIT_INSTANCE: (subjectId) =>
		prisma.factoryAuditInstance.findUnique({ where: { id: subjectId } }),

	CPP_REQUEST: (subjectId) =>
		prisma.cppRequest.findUnique({ where: { id: subjectId } }),

	HANDOUT_REQUEST: (subjectId) =>
		prisma.handoutRequest.findUnique({ where: { id: subjectId } }),
};

export async function findSubjectById(
	subjectType: WorkflowSubjectType,
	subjectId: string,
): Promise<Record<string, unknown>> {
	const resolver = subjectResolvers[subjectType];
	if (!resolver) {
		throw new ApiError(400, `Unknown workflow subject type "${subjectType}"`);
	}

	const subject = await resolver(subjectId);
	if (!subject) {
		throw new ApiError(404, `${subjectType} not found for id "${subjectId}"`);
	}

	return subject;
}

export async function getActiveWorkflowForSubject(
	subjectType: WorkflowSubjectType,
	subjectId: string,
) {
	return prisma.workflowInstance.findFirst({
		where: { subjectType, subjectId, isActive: true },
		orderBy: { created_at: "desc" },
		include: activeWorkflowInclude,
	});
}

// ─────────────────────────────────────────────────────────────────────────────
// updateSubjectStatus
//
// The third thing this file needs to know about each subject type: how to
// write its status back. Used by approveStage (final stage), rejectStage,
// and clarifyStage — the only thing that varies per call site is which
// status string gets passed in.
//
// DEALER_AUDIT_INSTANCE and FACTORY_AUDIT_INSTANCE are both deliberate
// no-ops: neither model has a stored status column — lifecycle is read off
// their linked WorkflowInstance(s), same reasoning documented for the old
// commented-out AUDIT_INSTANCE branch this replaces.
// DEALER_AUDIT_INSTANCE maps workflow statuses to audit statuses.
// FACTORY_AUDIT_INSTANCE is a deliberate no-op: the model has no stored
// status column, so its lifecycle is read off its linked WorkflowInstance(s).
// ─────────────────────────────────────────────────────────────────────────────

type Tx = Prisma.TransactionClient;

const statusUpdaters: Record<
	WorkflowSubjectType,
	(tx: Tx, subjectId: string, status: string) => Promise<unknown>
> = {
	EVENT_PROPOSAL: (tx, subjectId, status) =>
		tx.eventProposal.update({ where: { id: subjectId }, data: { status } }),

	VENDOR_ONBOARDING: (tx, subjectId, status) =>
		tx.vendorOnboarding.update({ where: { id: subjectId }, data: { status } }),

	MEDICAL_CLAIM: (tx, subjectId, status) =>
		tx.medicalClaim.update({ where: { id: subjectId }, data: { status } }),

	DEALER_AUDIT_INSTANCE: (tx, subjectId, status) => {
		const next: Record<string, string> = {
			APPROVED: "CLOSED", // approval completes the audit
			REJECTED: "REJECTED",
			PENDING: "UNDER_REVIEW", // returned by an approver
			IN_PROGRESS: "PENDING_APPROVAL", // reviewer resubmitted
		};
		return tx.dealerAuditInstance.update({
			where: { id: subjectId },
			data: {
				status: next[status] ?? status,
				...(status === "APPROVED" || status === "REJECTED"
					? { closedAt: new Date() }
					: {}),
			},
		});
	},
	FACTORY_AUDIT_INSTANCE: async () => undefined,

	CPP_REQUEST: (tx, subjectId, status) =>
		tx.cppRequest.update({ where: { id: subjectId }, data: { status } }),

	HANDOUT_REQUEST: (tx, subjectId, status) =>
		tx.handoutRequest.update({ where: { id: subjectId }, data: { status } }),
};

export async function updateSubjectStatus(
	tx: Tx,
	subjectType: WorkflowSubjectType,
	subjectId: string,
	status: string,
): Promise<void> {
	const updater = statusUpdaters[subjectType];
	if (!updater) return; // unwired subject type — no-op, same as commented-out AUDIT_INSTANCE branches above
	await updater(tx, subjectId, status);
}

// ─────────────────────────────────────────────────────────────────────────────
// clarifyResetStatus
//
// Clarify doesn't reuse a pass-through status like APPROVED/REJECTED — each
// subject resets to a different "who does this go back to" status.
// EVENT_PROPOSAL → PENDING (back to proposer)
// VENDOR_ONBOARDING → IN_REVIEW (back to initiating employee, not the vendor)
//
// DEALER_AUDIT_INSTANCE: real, but NOT the whole-subject reopen mediclaim
// uses. Dealer Audit's own confirmed rule is that only flagged items reopen
// on clarify — approved items stay locked. That selective locking lives on
// AuditItemResponse.reviewStatus in Dealer Audit's own domain code, not
// here. This entry only satisfies what the generic engine itself needs
// (what string to reset the subject to) — it does not, by itself, implement
// the per-item lock/unlock behavior. Don't assume this one value is the
// whole story for Dealer Audit's clarify flow.
//
// FACTORY_AUDIT_INSTANCE: UNVERIFIED PLACEHOLDER. The classification
// approval chain (sequential, admin-configured, named approvers) is
// approve-only for now by explicit product decision — Reject/Clarify
// semantics for this chain haven't been defined with the client yet, and
// Reject/Clarify should be hidden in the UI for this specific chain's
// stages until that lands. This value exists only so the Record type
// compiles; it is not a confirmed business decision. If this code path is
// ever actually reached for FACTORY_AUDIT_INSTANCE, treat that as a bug —
// the UI gate should have prevented it.
// ─────────────────────────────────────────────────────────────────────────────

const clarifyResetStatus: Record<WorkflowSubjectType, string> = {
	EVENT_PROPOSAL: "PENDING",
	VENDOR_ONBOARDING: "IN_REVIEW",
	MEDICAL_CLAIM: "CLARIFICATION_REQUESTED",
	DEALER_AUDIT_INSTANCE: "PENDING",
	FACTORY_AUDIT_INSTANCE: "PENDING", // UNVERIFIED — see comment above
	CPP_REQUEST: "CLARIFICATION_REQUESTED",
	HANDOUT_REQUEST: "CLARIFICATION_REQUESTED",
};

export function getClarifyResetStatus(
	subjectType: WorkflowSubjectType,
): string {
	return clarifyResetStatus[subjectType] ?? "PENDING";
}

const postClarifyHooks: Partial<
	Record<WorkflowSubjectType, (tx: Tx, subjectId: string) => Promise<void>>
> = {
	MEDICAL_CLAIM: (tx, subjectId) => notifyGuestOfClarification(tx, subjectId),
};

export async function runPostClarifyHook(
	tx: Tx,
	subjectType: WorkflowSubjectType,
	subjectId: string,
): Promise<void> {
	const hook = postClarifyHooks[subjectType];
	if (hook) await hook(tx, subjectId);
}

// ─────────────────────────────────────────────────────────────────────────────
// postApprovalHooks / runPostApprovalHook   ✅ NEW
//
// Mirror-image hook to postClarifyHooks, on the opposite end of the
// lifecycle: "something to run once a workflow's FINAL stage is approved,"
// rather than "something to run after a clarify." Nothing previously called
// back into subject-specific domain logic on final approval — approveStage
// only knew how to flip the subject's generic status (updateSubjectStatus)
// and notify its owner.
//
// FACTORY_AUDIT_INSTANCE needs this because VendorClassificationHistory
// (its own model) has a *required* `workflowInstanceId` — by the schema's
// own design, a classification decision can't be recorded until the
// workflow that ratified it exists and has actually reached final
// approval. There was no extension point that could satisfy that before
// this hook.
//
// Called from workflow.service.ts's approveStage, INSIDE the same
// transaction that flips WorkflowInstance.status to APPROVED — not after
// commit like the notify() calls, because this is a data write (the
// classification decision itself) that must be atomic with the approval,
// not a side-effect notification.
//
// Partial, not a full Record — most subject types have no post-approval
// domain action and simply have no entry here, same as postClarifyHooks.
// ─────────────────────────────────────────────────────────────────────────────

const postApprovalHooks: Partial<
	Record<
		WorkflowSubjectType,
		(tx: Tx, subjectId: string, workflowInstanceId: string) => Promise<void>
	>
> = {
	FACTORY_AUDIT_INSTANCE: async (tx, subjectId, workflowInstanceId) => {
		const classification = await computeFactoryAuditClassification(
			subjectId,
			tx,
		);
		await tx.vendorClassificationHistory.create({
			data: {
				auditInstanceId: subjectId,
				workflowInstanceId,
				bandLabel: classification.bandLabel,
				qualifiesFor: classification.qualifiesFor,
				overallScorePercent: classification.overallPercent,
			},
		});
	},
};

export async function runPostApprovalHook(
	tx: Tx,
	subjectType: WorkflowSubjectType,
	subjectId: string,
	workflowInstanceId: string,
): Promise<void> {
	const hook = postApprovalHooks[subjectType];
	if (hook) await hook(tx, subjectId, workflowInstanceId);
}

// ─────────────────────────────────────────────────────────────────────────────
// preApprovalValidators / runPreApprovalValidation
//
// The mirror-image hook to postClarifyHooks: instead of "something to run
// after a clarify," this is "something to check before an approve is
// allowed to go through." Needed because DEALER_AUDIT_INSTANCE has a real
// precondition mediclaim never needed — the final approve is only valid
// once every item on the audit has an individual reviewStatus of APPROVED.
// Without this, approveStage would let a reviewer approve the whole audit
// while items are still PENDING or CLARIFICATION_REQUESTED.
//
// Called from workflow.service.ts's approveStage, right after it fetches
// `stage` (which already includes `stage.workflow`), before the
// isStageApproved switch runs:
//
//   await runPreApprovalValidation(stage!.workflow.subjectType, stage!.workflow.subjectId);
//
// Partial, not a full Record — most subject types (EVENT_PROPOSAL,
// VENDOR_ONBOARDING, MEDICAL_CLAIM) have no such precondition and simply
// have no entry here, same as postClarifyHooks.
// ─────────────────────────────────────────────────────────────────────────────

const preApprovalValidators: Partial<
	Record<WorkflowSubjectType, (subjectId: string) => Promise<void>>
> = {
	// Medical claim: every bill line needs a decision (approved, or rejected
	// by a reviewer) and at least one line must stay approved — otherwise the
	// claim should be rejected instead. The claim decision endpoint saves the
	// line decisions before it calls approveStage, so this holds for it; this
	// guard stops the generic approve endpoint from skipping the line review.
	MEDICAL_CLAIM: async (subjectId) => {
		const bills = await prisma.medicalClaimBill.findMany({
			where: { claimId: subjectId },
			select: { approved: true, meta: true },
		});
		const isRejected = (meta: unknown) =>
			Boolean(meta) &&
			typeof meta === "object" &&
			(meta as { decision?: unknown }).decision === "REJECTED";
		const undecided = bills.filter(
			(bill) => !bill.approved && !isRejected(bill.meta),
		).length;
		if (undecided > 0) {
			throw new ApiError(
				400,
				`${undecided} bill line(s) still need an approve or reject decision`,
			);
		}
		if (!bills.some((bill) => bill.approved && !isRejected(bill.meta))) {
			throw new ApiError(
				400,
				"Every bill line is rejected. Reject the claim instead of approving it.",
			);
		}
	},
	DEALER_AUDIT_INSTANCE: async (subjectId) => {
		// AuditItemResponse keeps one row per round now (never overwritten),
		// so a flat count of reviewStatus != APPROVED would wrongly include
		// old, already-superseded rounds forever. Only the latest iteration
		// per item reflects current state — mirrors dealerAudit.service.ts's
		// pickLatestPerItem; duplicated here rather than imported, since this
		// shared kernel file shouldn't depend on a specific app's module.
		const responses = await prisma.auditItemResponse.findMany({
			where: { auditInstanceId: subjectId },
			select: { itemId: true, iteration: true, reviewStatus: true },
		});
		const latestByItem = new Map<string, (typeof responses)[number]>();
		for (const response of responses) {
			const current = latestByItem.get(response.itemId);
			if (!current || response.iteration > current.iteration) {
				latestByItem.set(response.itemId, response);
			}
		}
		const unresolved = [...latestByItem.values()].filter(
			(r) => r.reviewStatus !== "APPROVED",
		).length;
		if (unresolved > 0) {
			throw new ApiError(
				400,
				`${unresolved} item(s) still need a review decision before this can be approved`,
			);
		}
	},
};

export async function runPreApprovalValidation(
	subjectType: WorkflowSubjectType,
	subjectId: string,
): Promise<void> {
	const validator = preApprovalValidators[subjectType];
	if (validator) await validator(subjectId);
}

// ─────────────────────────────────────────────────────────────────────────────
// postFinalApprovalHooks  ✅ NEW
//
// Mirrors postClarifyHooks above — same strategy-map reasoning (new subject
// type = one new entry, no existing branch touched) — but deliberately NOT
// shaped like it: these hooks take no `tx`, because they must run strictly
// AFTER the approval transaction has committed, never inside it.
//
// runEventProposalFinalApprovalHooks talks to Shopify, sends mail, and
// opens its own transactions; running any of that while still holding
// approveStage's transaction locks would violate the transaction-
// discipline principle this codebase follows everywhere else (see
// crfOrder.service.ts's own notification comments). So the caller
// (workflow.service.ts's approveStage) invokes this only in its
// post-commit notify section, exactly where it already fires the "fully
// approved" notification.
//
// EVENT_PROPOSAL → runEventProposalFinalApprovalHooks, which composes the
// CRF post-approval souvenir stock check (order-readiness) AND the
// marketing artwork/printed-material forward — both defined in
// crfOrder.service.ts, both EPC-final-approval-triggered, so they're kept
// as one entry here rather than this registry growing a second slot per
// subject type.
//
// HANDOUT_REQUEST → runHandoutFinalApprovalHook (handoutsDecision.
// services.ts): places the Shopify order for the now-approved handout and
// stamps approvedAt. Handout's own approveHandout() already ran its stock
// check and rejected the request down a CANNOT_FULFIL path BEFORE ever
// calling the generic approveStage — so by the time this hook runs, stock
// is known good and this is purely "place the order," not a second
// shortfall check.
//
// Return type is Promise<Record<string, unknown>> rather than Promise<void>
// — not every hook has something worth surfacing back to the approve
// response (most subject types have no hook at all), but EVENT_PROPOSAL's
// does: { stockCheckFailed } needs to reach approveStage's response so the
// frontend can toast "Shopify unreachable — retry" right on the approve
// action, instead of the failure only being discoverable by reopening the
// CRF later. Hooks with nothing to report just resolve to {} — same
// convention as runPostClarifyHook returning void, just non-void here
// because this one has a caller that needs the data.
// ─────────────────────────────────────────────────────────────────────────────

const postFinalApprovalHooks: Partial<
	Record<
		WorkflowSubjectType,
		(subjectId: string) => Promise<Record<string, unknown>>
	>
> = {
	EVENT_PROPOSAL: (subjectId) => runEventProposalFinalApprovalHooks(subjectId),
	// Approved mail to TCS (CC proposer). Runs after the approval commit.
	CPP_REQUEST: async (subjectId) => {
		await notifyCppApproved(subjectId);
		return {};
	},
	HANDOUT_REQUEST: (subjectId) => runHandoutFinalApprovalHook(subjectId),
	// Approved claim PDF to the employee and the TCS person. Loaded on demand:
	// the mail module pulls in the PDF service, which imports this file.
	MEDICAL_CLAIM: async (subjectId) => {
		try {
			const { sendMedicalClaimApprovedMails } =
				await import("@medi-claim/mediclaim.approvedMail");
			await sendMedicalClaimApprovedMails(subjectId);
		} catch (error) {
			// Approval is already saved. A failed mail never undoes it.
			logger.error(
				`[MediClaim] Approved mail failed for ${subjectId}: ${(error as Error).message}`,
			);
		}
		return {};
	},
	// Report PDF to the dealer, cc reviewer.
	DEALER_AUDIT_INSTANCE: async (subjectId) => {
		try {
			await sendReportMail(subjectId);
		} catch (error) {
			// Approval is already saved. "Email report" on the report page resends.
			logger.error(
				`[DealerAudit] Report mail failed for ${subjectId}: ${(error as Error).message}`,
			);
		}
		return {};
	},
};

export async function runPostFinalApprovalHook(
	subjectType: WorkflowSubjectType,
	subjectId: string,
): Promise<Record<string, unknown>> {
	const hook = postFinalApprovalHooks[subjectType];
	if (!hook) return {};
	return hook(subjectId);
}

// Subject-specific action name + status for the "resubmitted" transition —
// same reasoning as clarifyResetStatus. Without this, every subject type
// resubmitting through activateFirstStageController would get EPC's
// action name/status literal, which is wrong the moment a second subject
// type uses the endpoint (as MEDICAL_CLAIM now does).
//
// FACTORY_AUDIT_INSTANCE's action is a genuine UNVERIFIED PLACEHOLDER value —
// approve-only chain, resubmit path unused until Reject/Clarify semantics
// are defined. DEALER_AUDIT_INSTANCE's is real and correct.
const resubmitActionBySubjectType: Record<WorkflowSubjectType, string> = {
	EVENT_PROPOSAL: "EPC_RESUBMITTED",
	VENDOR_ONBOARDING: "VENDOR_FORM_SUBMITTED",
	MEDICAL_CLAIM: "MEDICAL_CLAIM_RESUBMITTED",
	DEALER_AUDIT_INSTANCE: "DEALER_AUDIT_RESUBMITTED",
	FACTORY_AUDIT_INSTANCE: "FACTORY_AUDIT_RESUBMITTED", // UNVERIFIED PLACEHOLDER — see note above
	CPP_REQUEST: "CPP_RESUBMITTED",
	HANDOUT_REQUEST: "HANDOUT_RESUBMITTED",
};

const resubmitStatusBySubjectType: Record<WorkflowSubjectType, string> = {
	EVENT_PROPOSAL: "Resubmitted",
	VENDOR_ONBOARDING: "IN_PROGRESS",
	MEDICAL_CLAIM: "IN_PROGRESS",
	DEALER_AUDIT_INSTANCE: "IN_PROGRESS",
	FACTORY_AUDIT_INSTANCE: "IN_PROGRESS", // UNVERIFIED — see note above
	CPP_REQUEST: "IN_PROGRESS",
	HANDOUT_REQUEST: "PENDING_APPROVAL",
};

export function getResubmitAction(subjectType: WorkflowSubjectType): string {
	return resubmitActionBySubjectType[subjectType];
}

export function getResubmitStatus(subjectType: WorkflowSubjectType): string {
	return resubmitStatusBySubjectType[subjectType];
}

// workflowSubject.helper.ts — new export
export async function getCurrentStageApprovalOrThrow(
	userId: string,
	subjectType: WorkflowSubjectType,
	subjectId: string,
): Promise<{ workflowInstanceId: string; stageId: string }> {
	const activeWorkflow = await prisma.workflowInstance.findFirst({
		where: { subjectType, subjectId, isActive: true },
		select: { id: true },
	});
	if (!activeWorkflow) {
		throw new ApiError(404, "No active workflow found for this record");
	}

	const approval = await prisma.approval.findFirst({
		where: {
			approverId: userId,
			isExternalApprover: false,
			stage: {
				workflowId: activeWorkflow.id,
				isCurrentIteration: true,
				status: "IN_PROGRESS",
			},
		},
		select: { stageId: true },
	});
	if (!approval) {
		throw new ApiError(
			403,
			"You are not authorized to act on this record's current stage",
		);
	}

	return { workflowInstanceId: activeWorkflow.id, stageId: approval.stageId };
}

export type PendingOn =
	| { role: "NONE"; outcome: "APPROVED" | "REJECTED" }
	| { role: "PROPOSER" }
	| { role: "VENDOR" }
	| { role: "GUEST" }
	| { role: "APPROVER"; approvers: { id: string; name: string }[] };

type PendingOnApproval = {
	status: ApprovalStatus;
	approver: { id: string; first_name: string; last_name: string };
};

type PendingOnStage = {
	status: StageStatus;
	approvals: PendingOnApproval[];
};

type PendingOnWorkflow = {
	status: WorkflowStatus;
	stages: PendingOnStage[];
};

function isAwaitingProposer(currentStage: PendingOnStage | undefined): boolean {
	return (
		currentStage?.status === "IN_PROGRESS" &&
		currentStage.approvals.length === 0
	);
}

export function computePendingOn(
	workflow: PendingOnWorkflow | null,
): PendingOn {
	if (!workflow) return { role: "PROPOSER" };
	if (workflow.status === "APPROVED" || workflow.status === "REJECTED") {
		return { role: "NONE", outcome: workflow.status };
	}

	const currentStage = workflow.stages.find((s) => s.status === "IN_PROGRESS");
	if (isAwaitingProposer(currentStage)) return { role: "PROPOSER" };

	const pendingApprovals =
		currentStage?.approvals.filter((a) => a.status === "PENDING") ?? [];

	return {
		role: "APPROVER",
		approvers: pendingApprovals.map((a) => ({
			id: a.approver.id,
			name: `${a.approver.first_name} ${a.approver.last_name}`,
		})),
	};
}

// Batched — one query for every subject id on a page, instead of N calls.
export async function getPendingOnForMany(
	subjectType: WorkflowSubjectType,
	subjectIds: string[],
): Promise<Record<string, PendingOn>> {
	if (subjectIds.length === 0) return {};

	const workflows = await prisma.workflowInstance.findMany({
		where: { subjectType, subjectId: { in: subjectIds }, isActive: true },
		select: {
			subjectId: true,
			status: true,
			stages: {
				where: { isCurrentIteration: true, status: "IN_PROGRESS" },
				select: {
					status: true,
					approvals: {
						where: { status: "PENDING" },
						select: {
							status: true,
							approver: {
								select: { id: true, first_name: true, last_name: true },
							},
						},
					},
				},
			},
		},
	});

	const bySubjectId = new Map(workflows.map((w) => [w.subjectId, w]));
	return Object.fromEntries(
		subjectIds.map((id) => [id, computePendingOn(bySubjectId.get(id) ?? null)]),
	);
}

export function resolveVendorOnboardingPendingOn(
	status: string,
	workflowBasedPendingOn: PendingOn,
): PendingOn {
	return status === "AWAITING_VENDOR"
		? { role: "VENDOR" }
		: workflowBasedPendingOn;
}

const GUEST_TURN_STATUSES = new Set([
	"AWAITING_EX_EMPLOYEE",
	"CLARIFICATION_REQUESTED",
]);

export function resolveMedicalClaimPendingOn(
	status: string,
	workflowBasedPendingOn: PendingOn,
): PendingOn {
	return GUEST_TURN_STATUSES.has(status)
		? { role: "GUEST" }
		: workflowBasedPendingOn;
}
