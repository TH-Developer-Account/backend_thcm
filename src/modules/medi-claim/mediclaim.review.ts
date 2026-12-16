import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import logger from "@shared/utils/logger";
import {
	approveStage,
	clarifyStage,
	rejectStage,
} from "@workflow/workflow.service";
import { updateSubjectStatus } from "@workflow/workflowSubject.helper";
import type { Prisma } from "../../prisma/generated/prisma/client";
import {
	CLAIM_STATUS,
	IN_REVIEW_STATUSES,
	LINE_DECISION,
	MAX_REASON_LENGTH,
	MAX_REMARKS_LENGTH,
	MEDICAL_ACTIONS,
	MIN_REASON_LENGTH,
	REMARK_OPTIONS,
	claimStatusLabel,
	remarkLabel,
	type LineDecision,
} from "./mediclaim.constants";
import {
	isBillLockedForStage,
	mergeBillMeta,
	readBillMeta,
	type BillReview,
} from "./mediclaim.billRules";
import { computeStageSla, type StageSla } from "./mediclaim.sla";
import { formatInr, frontendUrl, sendMedicalNotice } from "./mediclaim.notice";
import { readClaimMeta } from "./mediclaim.yearEnd";
import { isEscalationMember } from "./mediclaim.escalationTeam";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.review.ts
//
// Line-item review and the claim-level decision (Dec 2026 change set, items
// 3 and 4).
//
//   - Every bill line gets its own Approve / Reject. The reviewer's choices
//     are kept on screen only: NOTHING is sent per line.
//   - ONE request carries the claim-level action (Approve, Reject or Send for
//     Clarification) together with every line decision: POST /:id/decision.
//   - Approver and TCS (external approver) have the same tools.
//   - Partial rejection: rejected lines are highlighted and stay rejected; the
//     approved lines move on. The retiree raises a fresh claim for rejected
//     bills. A line rejected by the Approver is locked for TCS.
//   - Approver approval (any stage but the last) → "Recommended for payment".
//     TCS approval (last stage) → APPROVED, shown as "Approved for payment",
//     which emails the retiree the claim PDF with the bills appended.
// ─────────────────────────────────────────────────────────────────────────────

export type DecisionAction = "APPROVE" | "REJECT" | "CLARIFY";

export type DecisionLineInput = {
	billId: string;
	decision?: LineDecision | null;
	/** Approved amount for an approved line; omitted = the claimed amount. */
	approvedClaimAmount?: number | string | null;
	/** REMARK_OPTIONS code (the remarks dropdown). */
	remarkCode?: string | null;
	/** Free text; required with remark code OTHER. */
	remarks?: string | null;
};

export type DecisionOutcome =
	| "RECOMMENDED_FOR_PAYMENT"
	| "APPROVED_FOR_PAYMENT"
	| "WAITING_FOR_OTHER_APPROVERS"
	| "REJECTED"
	| "CLARIFICATION_REQUESTED";

const toNumber = (value: unknown): number => {
	const parsed = Number(value ?? 0);
	return Number.isFinite(parsed) ? parsed : 0;
};
const round2 = (value: number) => Math.round(value * 100) / 100;
const fullName = (user?: { first_name: string; last_name: string } | null) =>
	user ? `${user.first_name} ${user.last_name}`.trim() : null;

const REMARK_CODES = new Set(REMARK_OPTIONS.map((option) => option.code));

/** "Bill beyond 3 months — scanned copy only" (label + optional note). */
export function composeRemarks(
	code: string | null | undefined,
	text: string | null | undefined,
): string | null {
	const note = text?.trim() || "";
	const label = code && code !== "OTHER" ? remarkLabel(code) : null;
	if (label && note) return `${label} — ${note}`.slice(0, MAX_REMARKS_LENGTH);
	return (label ?? note) || null;
}

// ── Review context (who is reviewing, which stage, SLA) ──────────────────────

const workflowSelect = {
	id: true,
	iteration: true,
	currentStage: true,
	status: true,
	stages: {
		where: { isCurrentIteration: true },
		orderBy: { stageOrder: "asc" as const },
		select: {
			id: true,
			stageOrder: true,
			stageName: true,
			status: true,
			startedAt: true,
			escalatedTo: true,
			approvals: {
				select: {
					approverId: true,
					status: true,
					isExternalApprover: true,
					approver: {
						select: { id: true, first_name: true, last_name: true, email: true },
					},
				},
			},
		},
	},
} satisfies Prisma.WorkflowInstanceSelect;

async function loadActiveWorkflow(claimId: string) {
	return prisma.workflowInstance.findFirst({
		where: { subjectType: "MEDICAL_CLAIM", subjectId: claimId, isActive: true },
		orderBy: { created_at: "desc" },
		select: workflowSelect,
	});
}

export type ReviewContext = {
	stageId: string;
	stageOrder: number;
	stageName: string | null;
	totalStages: number;
	isFinalStage: boolean;
	iteration: number;
	/** The logged-in user can decide this stage right now. */
	canDecide: boolean;
	/** The logged-in user is the stage's external approver (TCS). */
	isExternalApprover: boolean;
	pendingApprovers: Array<{ id: string; name: string }>;
	sla: StageSla | null;
	/** Escalation already sent for this stage (who to, from StageInstance.escalatedTo). */
	escalatedTo: string | null;
	/** Bills rejected by an earlier stage: shown, but not decidable now. */
	lockedBillIds: string[];
	/** Last manual "expedite" reminder (ISO), if any. */
	lastReminderAt: string | null;
	/**
	 * The user decides as the escalation team, in place of the pending
	 * approver(s) — internal stages only, never the TCS stage.
	 */
	actingAsEscalation: boolean;
};

/** A stage TCS (external approver) handles: the escalation team never decides it. */
const isExternalStage = (approvals: Array<{ isExternalApprover: boolean }>) =>
	approvals.some((approval) => approval.isExternalApprover);

/**
 * Where the claim stands in the workflow for `userId`: null when the claim is
 * not with an approver (awaiting the retiree, settled, rejected…).
 */
export async function getReviewContext(
	claim: {
		id: string;
		status: string;
		meta: unknown;
		workspaceId?: string | null;
		bills: Array<{ id: string; meta: unknown }>;
	},
	userId: string | null,
	now: Date = new Date(),
): Promise<ReviewContext | null> {
	if (!IN_REVIEW_STATUSES.includes(claim.status)) return null;
	const workflow = await loadActiveWorkflow(claim.id);
	if (!workflow || workflow.status !== "IN_PROGRESS") return null;

	const stage = workflow.stages.find(
		(item) => item.status === "IN_PROGRESS" && item.stageOrder === workflow.currentStage,
	);
	if (!stage) return null;

	const pending = stage.approvals.filter((approval) => approval.status === "PENDING");
	const mine = userId
		? stage.approvals.find((approval) => approval.approverId === userId)
		: undefined;

	const actingAsEscalation =
		!mine &&
		pending.length > 0 &&
		!isExternalStage(stage.approvals) &&
		(await isEscalationMember(userId, claim.workspaceId ?? null));

	const meta = readClaimMeta(claim.meta);
	return {
		stageId: stage.id,
		stageOrder: stage.stageOrder,
		stageName: stage.stageName,
		totalStages: workflow.stages.length,
		isFinalStage: !workflow.stages.some((item) => item.stageOrder > stage.stageOrder),
		iteration: workflow.iteration,
		canDecide: Boolean(mine && mine.status === "PENDING") || actingAsEscalation,
		isExternalApprover: Boolean(mine?.isExternalApprover),
		pendingApprovers: pending.map((approval) => ({
			id: approval.approver.id,
			name: fullName(approval.approver) ?? "Approver",
		})),
		sla: stage.startedAt ? computeStageSla(stage.startedAt, now) : null,
		escalatedTo: stage.escalatedTo,
		lockedBillIds: claim.bills
			.filter((bill) => isBillLockedForStage(bill.meta, stage.stageOrder, workflow.iteration))
			.map((bill) => bill.id),
		lastReminderAt:
			typeof meta.lastReminderAt === "string" ? (meta.lastReminderAt as string) : null,
		actingAsEscalation,
	};
}

/** What the claim detail returns per bill, on top of the stored columns. */
export function describeBillReview(meta: unknown) {
	const parsed = readBillMeta(meta);
	return {
		decision: parsed.decision ?? null,
		remarkCode: parsed.remarkCode ?? null,
		reviews: parsed.reviews ?? [],
		rejectedAtStage: parsed.rejectedAtStage ?? null,
	};
}

// ── The claim-level decision ─────────────────────────────────────────────────

type DecideParams = {
	claimId: string;
	userId: string;
	action: DecisionAction;
	reason: string;
	lines?: DecisionLineInput[];
};

export async function decideMedicalClaim({
	claimId,
	userId,
	action,
	reason,
	lines = [],
}: DecideParams): Promise<{ outcome: DecisionOutcome; status: string; message: string }> {
	if (!["APPROVE", "REJECT", "CLARIFY"].includes(action)) {
		throw new ApiError(400, "action must be APPROVE, REJECT or CLARIFY");
	}
	const trimmedReason = String(reason ?? "").trim();
	if (trimmedReason.length < MIN_REASON_LENGTH) {
		throw new ApiError(400, `A reason of at least ${MIN_REASON_LENGTH} characters is required`);
	}
	if (trimmedReason.length > MAX_REASON_LENGTH) {
		throw new ApiError(400, `The reason must be at most ${MAX_REASON_LENGTH} characters`);
	}
	if (!Array.isArray(lines)) throw new ApiError(400, "lines must be an array");

	const claim = await prisma.medicalClaim.findUnique({
		where: { id: claimId },
		select: {
			id: true,
			status: true,
			referenceNumber: true,
			employeeName: true,
			email: true,
			initiatedById: true,
			workspaceId: true,
			bills: {
				orderBy: { id: "asc" },
				select: {
					id: true,
					billNo: true,
					claimHead: true,
					amount: true,
					approved: true,
					approvedClaimAmount: true,
					remarks: true,
					meta: true,
				},
			},
		},
	});
	if (!claim) throw new ApiError(404, "Medical claim not found");
	if (!IN_REVIEW_STATUSES.includes(claim.status)) {
		throw new ApiError(
			400,
			`This claim is ${claimStatusLabel(claim.status).toLowerCase()} and can't be reviewed now`,
		);
	}
	if (!claim.bills.length) throw new ApiError(400, "This claim has no bills to review");

	const workflow = await loadActiveWorkflow(claim.id);
	if (!workflow || workflow.status !== "IN_PROGRESS") {
		throw new ApiError(404, "No active workflow found for this claim");
	}
	const stage = workflow.stages.find(
		(item) => item.status === "IN_PROGRESS" && item.stageOrder === workflow.currentStage,
	);
	if (!stage) throw new ApiError(400, "No approval stage is active for this claim");

	const myApproval = stage.approvals.find((approval) => approval.approverId === userId);
	const pendingApprovals = stage.approvals.filter((approval) => approval.status === "PENDING");
	// The escalation team decides in place of the pending approver(s), on
	// internal stages only (never the TCS / external stage).
	let actingAsEscalation = false;
	if (!myApproval) {
		if (isExternalStage(stage.approvals)) {
			throw new ApiError(403, "Only TCS can decide this claim at the current stage");
		}
		if (!(await isEscalationMember(userId, claim.workspaceId))) {
			throw new ApiError(403, "You are not an approver on this claim's current stage");
		}
		if (!pendingApprovals.length) {
			throw new ApiError(400, "Every approver on this stage has already acted");
		}
		actingAsEscalation = true;
	} else if (myApproval.status !== "PENDING") {
		throw new ApiError(400, "You have already acted on this stage");
	}
	// The approval row the workflow kernel marks (ours, or a pending approver's).
	const kernelApproverId = actingAsEscalation ? pendingApprovals[0].approverId : userId;
	const onBehalfNames = pendingApprovals
		.map((approval) => fullName(approval.approver))
		.filter(Boolean)
		.join(", ");

	const reviewer = await prisma.user.findUnique({
		where: { id: userId },
		select: { first_name: true, last_name: true },
	});
	const reviewerName = actingAsEscalation
		? `${fullName(reviewer) ?? "Escalation team"} (escalation team)`
		: fullName(reviewer);

	// ── validate the lines ──
	const billById = new Map(claim.bills.map((bill) => [bill.id, bill]));
	const lineByBillId = new Map<string, DecisionLineInput>();
	for (const line of lines) {
		if (!line || typeof line.billId !== "string") {
			throw new ApiError(400, "Every line needs a billId");
		}
		if (!billById.has(line.billId)) {
			throw new ApiError(400, `Bill ${line.billId} does not belong to this claim`);
		}
		if (
			line.decision != null &&
			line.decision !== LINE_DECISION.APPROVED &&
			line.decision !== LINE_DECISION.REJECTED
		) {
			throw new ApiError(400, "A line decision must be APPROVED or REJECTED");
		}
		if (line.remarkCode && !REMARK_CODES.has(line.remarkCode)) {
			throw new ApiError(400, `Unknown remark "${line.remarkCode}"`);
		}
		if ((line.remarks ?? "").length > MAX_REMARKS_LENGTH) {
			throw new ApiError(400, `Remarks must be at most ${MAX_REMARKS_LENGTH} characters`);
		}
		lineByBillId.set(line.billId, line);
	}

	const isLocked = (bill: (typeof claim.bills)[number]) =>
		isBillLockedForStage(bill.meta, stage.stageOrder, workflow.iteration);
	const openBills = claim.bills.filter((bill) => !isLocked(bill));
	const billLabel = (bill: (typeof claim.bills)[number]) =>
		bill.billNo ? `Bill ${bill.billNo}` : String(bill.claimHead);

	type Planned = {
		billId: string;
		data: Prisma.MedicalClaimBillUpdateInput;
	};
	const planned: Planned[] = [];
	const now = new Date();
	const reviewEntry = (
		decision: LineDecision,
		amount: number,
		remarkCode: string | null,
		remarks: string | null,
	): BillReview => ({
		stageOrder: stage.stageOrder,
		stageName: stage.stageName,
		iteration: workflow.iteration,
		decision,
		approvedAmount: amount,
		remarkCode,
		remarks,
		byId: userId,
		byName: reviewerName,
		external: Boolean(myApproval?.isExternalApprover),
		at: now.toISOString(),
	});

	let approvedCount = 0;
	let rejectedCount = 0;
	let approvedTotal = 0;
	const rejectedLabels: string[] = [];

	if (action === "APPROVE") {
		const undecided = openBills.filter((bill) => !lineByBillId.get(bill.id)?.decision);
		if (undecided.length) {
			throw new ApiError(
				400,
				`Approve or reject every bill line first. Not decided: ${undecided.map(billLabel).join(", ")}`,
			);
		}

		for (const bill of openBills) {
			const line = lineByBillId.get(bill.id)!;
			const claimed = toNumber(bill.amount);
			const remarkCode = line.remarkCode ?? null;
			const note = line.remarks?.trim() || null;
			if (remarkCode === "OTHER" && !note) {
				throw new ApiError(400, `${billLabel(bill)}: describe the reason for "Other"`);
			}
			// This reviewer's own remark (an approved line without one keeps the
			// earlier stage's remark, see below).
			const remarks = composeRemarks(remarkCode, note);

			if (line.decision === LINE_DECISION.REJECTED) {
				if (!remarks) {
					throw new ApiError(400, `${billLabel(bill)}: pick a reason for rejecting this line`);
				}
				rejectedCount += 1;
				rejectedLabels.push(`${billLabel(bill)} (${remarks})`);
				planned.push({
					billId: bill.id,
					data: {
						approved: false,
						approvedClaimAmount: 0,
						remarks,
						meta: mergeBillMeta(bill.meta, {
							decision: LINE_DECISION.REJECTED,
							remarkCode,
							rejectedAtStage: stage.stageOrder,
							rejectedIteration: workflow.iteration,
							reviews: [
								...(readBillMeta(bill.meta).reviews ?? []),
								reviewEntry(LINE_DECISION.REJECTED, 0, remarkCode, remarks),
							],
						}) as Prisma.InputJsonValue,
					},
				});
				continue;
			}

			const rawAmount = line.approvedClaimAmount;
			const amount =
				rawAmount === null || rawAmount === undefined || String(rawAmount).trim() === ""
					? claimed
					: Number(rawAmount);
			if (!Number.isFinite(amount) || amount < 0) {
				throw new ApiError(400, `${billLabel(bill)}: the approved amount must be 0 or more`);
			}
			if (amount > claimed + 0.001) {
				throw new ApiError(
					400,
					`${billLabel(bill)}: the approved amount can't exceed the claimed ${formatInr(claimed)}`,
				);
			}
			if (amount < claimed - 0.001 && !remarks) {
				throw new ApiError(
					400,
					`${billLabel(bill)}: add a remark when approving less than the claimed amount`,
				);
			}
			approvedCount += 1;
			approvedTotal += amount;
			planned.push({
				billId: bill.id,
				data: {
					approved: true,
					approvedClaimAmount: round2(amount),
					remarks: remarks ?? bill.remarks,
					meta: mergeBillMeta(bill.meta, {
						decision: LINE_DECISION.APPROVED,
						remarkCode,
						rejectedAtStage: null,
						rejectedIteration: null,
						reviews: [
							...(readBillMeta(bill.meta).reviews ?? []),
							reviewEntry(LINE_DECISION.APPROVED, round2(amount), remarkCode, remarks),
						],
					}) as Prisma.InputJsonValue,
				},
			});
		}

		if (approvedCount === 0) {
			throw new ApiError(
				400,
				"Every bill line is rejected. Use Reject to reject the whole claim instead.",
			);
		}
	} else if (action === "REJECT") {
		// The whole claim is rejected: every open line is rejected with it.
		for (const bill of openBills) {
			const line = lineByBillId.get(bill.id);
			const remarkCode = line?.remarkCode ?? null;
			const remarks =
				composeRemarks(remarkCode, line?.remarks) ??
				bill.remarks ??
				trimmedReason.slice(0, MAX_REMARKS_LENGTH);
			rejectedCount += 1;
			planned.push({
				billId: bill.id,
				data: {
					approved: false,
					approvedClaimAmount: 0,
					remarks,
					meta: mergeBillMeta(bill.meta, {
						decision: LINE_DECISION.REJECTED,
						remarkCode,
						rejectedAtStage: stage.stageOrder,
						rejectedIteration: workflow.iteration,
						reviews: [
							...(readBillMeta(bill.meta).reviews ?? []),
							reviewEntry(LINE_DECISION.REJECTED, 0, remarkCode, remarks),
						],
					}) as Prisma.InputJsonValue,
				},
			});
		}
	} else {
		// CLARIFY: the retiree corrects the claim and resubmits; every line is
		// reviewed again from scratch, so decisions are cleared. The remarks
		// stay, so the retiree can read what to fix.
		for (const bill of claim.bills) {
			const line = lineByBillId.get(bill.id);
			const remarkCode = line?.remarkCode ?? null;
			const remarks = line ? composeRemarks(remarkCode, line.remarks) : bill.remarks;
			planned.push({
				billId: bill.id,
				data: {
					approved: false,
					approvedClaimAmount: null,
					remarks,
					meta: mergeBillMeta(bill.meta, {
						decision: null,
						remarkCode,
						rejectedAtStage: null,
						rejectedIteration: null,
					}) as Prisma.InputJsonValue,
				},
			});
		}
	}

	// ── 1. save the line decisions (one transaction) ──
	const summary =
		action === "CLARIFY"
			? "Sent back to the retiree for clarification."
			: action === "REJECT"
				? `Rejected the whole claim (${rejectedCount} line${rejectedCount === 1 ? "" : "s"}).`
				: `Approved ${approvedCount} line${approvedCount === 1 ? "" : "s"} (${formatInr(round2(approvedTotal))})${
						rejectedCount
							? `, rejected ${rejectedCount}: ${rejectedLabels.join("; ")}`
							: ""
					}.`;

	await prisma.$transaction(async (tx) => {
		for (const item of planned) {
			await tx.medicalClaimBill.update({ where: { id: item.billId }, data: item.data });
		}
		await tx.activityLog.create({
			data: {
				subjectType: "MEDICAL_CLAIM",
				subjectId: claim.id,
				actorId: userId,
				action: MEDICAL_ACTIONS.LINE_ITEMS_REVIEWED,
				workflowId: workflow.id,
				stageId: stage.id,
				metadata: {
					reason: `${stage.stageName ?? `Stage ${stage.stageOrder}`}: ${summary}${
						actingAsEscalation ? ` Decided by the escalation team on behalf of ${onBehalfNames}.` : ""
					}`,
					action,
					approved: approvedCount,
					rejected: rejectedCount,
					...(actingAsEscalation
						? { escalation: true, onBehalfOf: pendingApprovals.map((a) => a.approverId) }
						: {}),
				},
			},
		});
	});

	// ── 2. the claim-level workflow action ──
	if (action === "CLARIFY") {
		await clarifyStage({
			stageId: stage.id,
			userId: kernelApproverId,
			reason: trimmedReason,
			actorId: userId,
		});
		return {
			outcome: "CLARIFICATION_REQUESTED",
			status: CLAIM_STATUS.CLARIFICATION_REQUESTED,
			message: "Sent back to the retiree for clarification. They have been emailed.",
		};
	}

	if (action === "REJECT") {
		await rejectStage({ stageId: stage.id, userId: kernelApproverId, reason: trimmedReason });
		await prisma.activityLog.create({
			data: {
				subjectType: "MEDICAL_CLAIM",
				subjectId: claim.id,
				actorId: userId,
				action: MEDICAL_ACTIONS.REJECTED,
				workflowId: workflow.id,
				stageId: stage.id,
				metadata: { reason: trimmedReason },
			},
		});
		if (claim.email) {
			await sendMedicalNotice({
				to: claim.email,
				subject: `Medical claim ${claim.referenceNumber} rejected`,
				title: "Your medical claim was rejected",
				greeting: `Dear ${claim.employeeName || "Sir/Madam"},`,
				message: `Your medical reimbursement claim has been rejected. Reason: ${trimmedReason}`,
				claimReference: claim.referenceNumber,
				statusLabel: "Rejected",
				note: "If some bills are still payable, you can raise them in a fresh claim from the guest portal.",
				ctaLabel: "Open the guest portal",
				ctaUrl: frontendUrl("/guest/login"),
			});
		}
		return {
			outcome: "REJECTED",
			status: CLAIM_STATUS.REJECTED,
			message: "The claim has been rejected and the retiree has been emailed.",
		};
	}

	if (actingAsEscalation) {
		// Every pending approver on the stage is covered (so an "ALL approvers"
		// stage still completes): all but one are marked here, the last one
		// goes through the kernel, which moves the workflow on.
		const others = pendingApprovals.slice(1).map((approval) => approval.approverId);
		const lastApproverId = pendingApprovals[0].approverId;
		if (others.length) {
			await prisma.approval.updateMany({
				where: { stageId: stage.id, approverId: { in: others }, status: "PENDING" },
				data: { status: "APPROVED", actedAt: new Date() },
			});
		}
		try {
			await approveStage({
				stageId: stage.id,
				userId: lastApproverId,
				reason: trimmedReason,
				actorId: userId,
			});
		} catch (error) {
			if (others.length) {
				await prisma.approval
					.updateMany({
						where: { stageId: stage.id, approverId: { in: others } },
						data: { status: "PENDING", actedAt: null },
					})
					.catch(() => undefined);
			}
			throw error;
		}
	} else {
		await approveStage({ stageId: stage.id, userId, reason: trimmedReason });
	}

	const [stageAfter, workflowAfter] = await Promise.all([
		prisma.stageInstance.findUnique({ where: { id: stage.id }, select: { status: true } }),
		prisma.workflowInstance.findUnique({
			where: { id: workflow.id },
			select: { status: true },
		}),
	]);

	if (workflowAfter?.status === "APPROVED") {
		return {
			outcome: "APPROVED_FOR_PAYMENT",
			status: CLAIM_STATUS.APPROVED,
			message: rejectedCount
				? `Approved for payment. ${rejectedCount} rejected line${rejectedCount === 1 ? "" : "s"} must be raised in a fresh claim; the retiree has been emailed the claim PDF.`
				: "Approved for payment. The retiree has been emailed the claim PDF with the bills.",
		};
	}

	if (stageAfter?.status === "APPROVED") {
		// An intermediate stage (the Approver) approved it → waiting on TCS.
		try {
			await prisma.$transaction(async (tx) => {
				await updateSubjectStatus(
					tx,
					"MEDICAL_CLAIM",
					claim.id,
					CLAIM_STATUS.RECOMMENDED_FOR_PAYMENT,
				);
				await tx.activityLog.create({
					data: {
						subjectType: "MEDICAL_CLAIM",
						subjectId: claim.id,
						actorId: userId,
						action: MEDICAL_ACTIONS.RECOMMENDED,
						workflowId: workflow.id,
						stageId: stage.id,
						metadata: { reason: "Recommended for payment." },
					},
				});
			});
		} catch (error) {
			logger.error(
				`[MediClaimReview] Could not mark ${claim.referenceNumber} recommended: ${(error as Error).message}`,
			);
		}
		return {
			outcome: "RECOMMENDED_FOR_PAYMENT",
			status: CLAIM_STATUS.RECOMMENDED_FOR_PAYMENT,
			message: "Recommended for payment. The claim is now with TCS.",
		};
	}

	return {
		outcome: "WAITING_FOR_OTHER_APPROVERS",
		status: claim.status,
		message: "Your approval is recorded. Other approvers on this stage still need to act.",
	};
}
