import { createHash } from "crypto";
import path from "path";
import { prisma } from "@shared/config/prisma";
import { formatStatusLabel } from "@pdf/pdfFieldFormatter";
import ApiError from "@shared/utils/apiError";
import {
	computePendingOn,
	resolveMedicalClaimPendingOn,
	PendingOn,
} from "@workflow/workflowSubject.helper";
import {
	getLiveEligibilityForClaim,
	HOSPITALISATION_ANNUAL_CAP,
	HOSPITALISATION_CLAIM_HEAD,
	isHospitalisationGrade,
} from "./mediclaim.helper";

// ─────────────────────────────────────────────────────────────────────────────
// MEDICAL CLAIM — PDF DATA ASSEMBLER
//
// Single responsibility: fetch the MedicalClaim record, its bills, its
// workflow and its activity log, and shape them into the flat structure the
// docDefinition builder expects. Knows nothing about pdfmake, S3, or
// rendering. Mirrors vendorOnboardingAssembler.ts.
// ─────────────────────────────────────────────────────────────────────────────

const SUBJECT_TYPE = "MEDICAL_CLAIM";

/** Statuses after which every line item has a final decision. */
import { isBillRejected } from "./mediclaim.billRules";

const DECIDED_STATUSES = new Set(["APPROVED", "CLOSED"]);

/** Formats pdf-lib can append (see kernel/pdf/pdfAttachmentMerger.ts). */
const MERGEABLE_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg"]);

export interface MedicalClaimWorkflowApproval {
	approverName: string;
	approverDesignation: string | null;
	status: string;
	actedAt: Date | null;
	reason: string | null;
	isExternalApprover: boolean;
}

export interface MedicalClaimWorkflowStage {
	stageOrder: number;
	stageName: string | null;
	strategy: string;
	minApprovals: number | null;
	status: string;
	approvals: MedicalClaimWorkflowApproval[];
}

export interface MedicalClaimAuditEntry {
	action: string;
	createdAt: Date;
	performedBy: string;
	reason: string | null;
}

/** One row of the eligibility summary (a limit bucket). */
export interface MedicalClaimEligibilityRow {
	label: string;
	annualLimit: number | null;
	settledEarlier: number | null;
	claimedNow: number;
	approvedNow: number | null;
}

export interface MedicalClaimPdfData {
	claim: {
		referenceNumber: string;
		employeeName: string | null;
		ticketNumber: string | null;
		mobile: string | null;
		email: string | null;
		grade: string | null;
		location: string | null;
		patientName: string | null;
		claimCover: string | null;
		spouseName: string | null;
		medicalAdvanceTaken: number | null;
		submittedAt: Date | null;
		financialYear: number | null;
	};
	eligibility: {
		rows: MedicalClaimEligibilityRow[];
		totalClaimed: number | null;
		totalApproved: number | null;
		/** Bills have a final decision (claim approved or closed). */
		decided: boolean;
	};
	bills: Array<{
		claimHead: string;
		billNo: string | null;
		billName: string | null;
		billDate: Date | null;
		patient: string | null;
		amount: number;
		approvedClaimAmount: number | null;
		approved: boolean;
		/** Rejected by a reviewer (line-item review); counts 0. */
		rejected: boolean;
		remarks: string | null;
	}>;
	declaration: {
		acceptedAt: Date | null;
		signatureName: string | null;
		signatureDate: Date | null;
	};
	/** Bill files, in bill order. `merged` = appended to the end of this PDF. */
	documents: Array<{
		label: string;
		fileName: string;
		s3Key: string;
		merged: boolean;
	}>;
	workflow: { stages: MedicalClaimWorkflowStage[] } | null;
	auditTrail: MedicalClaimAuditEntry[];
	pendingOn: PendingOn;
	status: string;
	generatedAt: Date;
}

// Prisma's Decimal fields aren't plain numbers — normalise once here so the
// docDefinition builder only ever deals with `number | null`.
const toNumber = (value: unknown): number | null =>
	value === null || value === undefined ? null : Number(value);

const round2 = (value: number) => Math.round(value * 100) / 100;

export async function assembleMedicalClaimPdfData(
	claimId: string,
): Promise<MedicalClaimPdfData> {
	const claim = await prisma.medicalClaim.findUnique({
		where: { id: claimId },
		include: { bills: { orderBy: { id: "asc" } } },
	});

	if (!claim) {
		throw new ApiError(404, "Medical claim record not found");
	}

	const [workflow, activityLogs] = await Promise.all([
		prisma.workflowInstance.findFirst({
			where: { subjectType: SUBJECT_TYPE, subjectId: claimId },
			orderBy: { created_at: "desc" },
			select: {
				status: true,
				stages: {
					where: { isCurrentIteration: true },
					orderBy: { stageOrder: "asc" },
					select: {
						stageOrder: true,
						stageName: true,
						strategy: true,
						minApprovals: true,
						status: true,
						approvals: {
							select: {
								status: true,
								actedAt: true,
								reason: true,
								isExternalApprover: true,
								approver: {
									select: {
										id: true,
										first_name: true,
										last_name: true,
										designation: { select: { name: true } },
									},
								},
							},
						},
					},
				},
			},
		}),
		prisma.activityLog.findMany({
			where: { subjectType: SUBJECT_TYPE, subjectId: claimId },
			orderBy: { createdAt: "asc" },
			select: {
				action: true,
				createdAt: true,
				metadata: true,
				actor: { select: { first_name: true, last_name: true } },
				actorGuest: { select: { name: true, mobile: true } },
			},
		}),
	]);

	const decided = DECIDED_STATUSES.has(claim.status);

	// ── Bills ──
	const bills = claim.bills.map((bill) => ({
		claimHead: bill.claimHead as string,
		billNo: bill.billNo,
		billName: bill.billName,
		billDate: bill.billDate,
		patient: bill.patient,
		amount: toNumber(bill.amount) as number,
		approvedClaimAmount: toNumber(bill.approvedClaimAmount),
		approved: bill.approved,
		rejected: isBillRejected(bill.meta),
		remarks: bill.remarks,
	}));

	/** What counts for a bill once approved: the approver's amount, else the bill amount. */
	const approvedValue = (bill: (typeof bills)[number]) =>
		bill.approved && !bill.rejected ? (bill.approvedClaimAmount ?? bill.amount) : 0;

	const sum = (
		list: typeof bills,
		pick: (bill: (typeof bills)[number]) => number,
	) => round2(list.reduce((total, bill) => total + pick(bill), 0));

	// ── Eligibility summary ──
	// Regular bucket: the snapshot stored at submission (cap − settled).
	// Hospitalisation bucket (EG grades): not snapshotted, so "settled earlier"
	// is read live, excluding this claim.
	const hospitalBills = bills.filter(
		(bill) => bill.claimHead === HOSPITALISATION_CLAIM_HEAD,
	);
	const regularBills = bills.filter(
		(bill) => bill.claimHead !== HOSPITALISATION_CLAIM_HEAD,
	);
	const isEg = isHospitalisationGrade(claim.grade);
	const storedEligible = toNumber(claim.eligibleAmount);
	const storedSettled = toNumber(claim.alreadySettled);

	const rows: MedicalClaimEligibilityRow[] = [
		{
			label: isEg ? "Non-hospitalisation" : "Annual limit",
			annualLimit:
				storedEligible !== null && storedSettled !== null
					? round2(storedEligible + storedSettled)
					: null,
			settledEarlier: storedSettled,
			claimedNow: sum(regularBills, (b) => b.amount),
			approvedNow: decided ? sum(regularBills, approvedValue) : null,
		},
	];

	if (isEg) {
		let hospitalSettled: number | null = null;
		try {
			const live = await getLiveEligibilityForClaim(prisma as never, {
				id: claim.id,
				guestId: claim.guestId,
				mobile: claim.mobile,
				grade: claim.grade,
				ticketNumber: claim.ticketNumber,
				enrollmentId: claim.enrollmentId,
				created_at: claim.created_at,
			});
			hospitalSettled = live?.hospitalisation?.alreadySettled ?? null;
		} catch {
			hospitalSettled = null; // the PDF still renders; the cell shows "—"
		}
		rows.push({
			label: "Hospitalisation",
			annualLimit: HOSPITALISATION_ANNUAL_CAP,
			settledEarlier: hospitalSettled,
			claimedNow: sum(hospitalBills, (b) => b.amount),
			approvedNow: decided ? sum(hospitalBills, approvedValue) : null,
		});
	}

	// ── Documents: one file per bill; PDF/PNG/JPG are appended at the end ──
	// Once the claim is decided only the APPROVED bills are appended (the
	// approved claim PDF goes to the retiree); rejected ones are listed but
	// not attached.
	const documents = claim.bills
		.filter((bill) => Boolean(bill.s3Key))
		.map((bill, index) => {
			const s3Key = bill.s3Key as string;
			const extension = path.extname(s3Key).toLowerCase();
			const rejected = isBillRejected(bill.meta);
			return {
				label: `Bill ${index + 1}: ${formatStatusLabel(bill.claimHead)}${bill.billNo ? ` (${bill.billNo})` : ""}${rejected ? " — rejected, not attached" : ""}`,
				fileName: path.basename(s3Key),
				s3Key,
				merged: MERGEABLE_EXTENSIONS.has(extension) && !(decided && rejected),
			};
		});

	const meta = (claim.meta ?? null) as { eligibilityYear?: number } | null;

	const pendingOn = resolveMedicalClaimPendingOn(
		claim.status,
		computePendingOn(workflow),
	);

	return {
		claim: {
			referenceNumber: claim.referenceNumber,
			employeeName: claim.employeeName,
			ticketNumber: claim.ticketNumber,
			mobile: claim.mobile,
			email: claim.email,
			grade: claim.grade,
			location: claim.location,
			patientName: claim.patientName,
			claimCover: claim.claimCover,
			spouseName: claim.spouseName,
			medicalAdvanceTaken: toNumber(claim.medicalAdvanceTaken),
			submittedAt: claim.submittedAt,
			financialYear: meta?.eligibilityYear ?? null,
		},
		eligibility: {
			rows,
			totalClaimed: sum(bills, (b) => b.amount),
			totalApproved: decided ? sum(bills, approvedValue) : null,
			decided,
		},
		bills,
		declaration: {
			acceptedAt: claim.declarationAcceptedAt,
			signatureName: claim.signatureName,
			signatureDate: claim.signatureDate,
		},
		documents,
		workflow: workflow
			? {
					stages: workflow.stages.map((stage) => ({
						stageOrder: stage.stageOrder,
						stageName: stage.stageName,
						strategy: stage.strategy,
						minApprovals: stage.minApprovals,
						status: stage.status,
						approvals: stage.approvals.map((approval) => ({
							approverName: `${approval.approver.first_name} ${approval.approver.last_name}`,
							approverDesignation: approval.approver.designation?.name ?? null,
							status: approval.status,
							actedAt: approval.actedAt,
							reason: approval.reason,
							isExternalApprover: approval.isExternalApprover,
						})),
					})),
				}
			: null,
		auditTrail: activityLogs.map((log) => ({
			action: log.action?.trim() || "—",
			createdAt: log.createdAt,
			performedBy: log.actor
				? `${log.actor.first_name} ${log.actor.last_name}`
				: log.actorGuest
					? `${log.actorGuest.name ?? log.actorGuest.mobile ?? "Retiree"} (retiree)`
					: "System",
			reason: (log.metadata as { reason?: string } | null)?.reason ?? null,
		})),
		pendingOn,
		status: claim.status,
		generatedAt: new Date(),
	};
}

/** Files to append after the record pages: only formats pdf-lib can embed. */
export function getMedicalClaimAttachmentS3Keys(
	data: MedicalClaimPdfData,
): string[] {
	return data.documents.filter((doc) => doc.merged).map((doc) => doc.s3Key);
}

// ─────────────────────────────────────────────────────────────────────────────
// Cache key suffix for the PDF registry. Anything printed in the PDF that can
// change after the first render must be in here, or the old PDF is served:
// bill files, line-item decisions, status, approvals and the activity log.
// ─────────────────────────────────────────────────────────────────────────────
export function computeMedicalClaimCacheVersion(
	data: MedicalClaimPdfData,
): string {
	const approvalParts: string[] = [];
	for (const stage of data.workflow?.stages ?? []) {
		for (const approval of stage.approvals) {
			approvalParts.push(
				`${stage.stageOrder}:${approval.status}:${approval.actedAt ? approval.actedAt.toISOString() : ""}`,
			);
		}
	}
	const lastAudit = data.auditTrail[data.auditTrail.length - 1];
	const parts = [
		data.status,
		...data.documents.map((doc) => doc.s3Key),
		...data.bills.map(
			(bill) =>
				`${bill.amount}:${bill.approved}:${bill.rejected}:${bill.approvedClaimAmount ?? ""}:${bill.remarks ?? ""}`,
		),
		...approvalParts,
		String(data.auditTrail.length),
		lastAudit ? lastAudit.createdAt.toISOString() : "",
	];
	return createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 10);
}
