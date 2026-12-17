// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.constants.ts
//
// One place for the medical-claim statuses and the business rules that more
// than one file needs (limits, SLA, bill age, remark reasons). Pure values, no
// DB access, so the worker process and the API can both import it cheaply.
// ─────────────────────────────────────────────────────────────────────────────

/** Every status a MedicalClaim row can hold (MedicalClaim.status is a plain string). */
export const CLAIM_STATUS = {
	/** HR initiated; the retiree has not submitted the emailed form yet. */
	AWAITING_EX_EMPLOYEE: "AWAITING_EX_EMPLOYEE",
	/** Submitted; waiting on the first approval stage (Approver). */
	IN_PROGRESS: "IN_PROGRESS",
	/** An intermediate stage (Approver) approved it; waiting on TCS. */
	RECOMMENDED_FOR_PAYMENT: "RECOMMENDED_FOR_PAYMENT",
	/** Sent back to the retiree to correct and resubmit. */
	CLARIFICATION_REQUESTED: "CLARIFICATION_REQUESTED",
	/** Final stage (TCS) approved it: "Approved for Payment". */
	APPROVED: "APPROVED",
	REJECTED: "REJECTED",
	CLOSED: "CLOSED",
	/** Started for a financial year that ended before the retiree submitted. */
	EXPIRED: "EXPIRED",
} as const;

export type ClaimStatus = (typeof CLAIM_STATUS)[keyof typeof CLAIM_STATUS];

/** Approved amounts on these claims count as used. CLOSED = approved + closed. */
export const SETTLED_CLAIM_STATUSES: readonly string[] = [
	CLAIM_STATUS.APPROVED,
	CLAIM_STATUS.CLOSED,
];

/**
 * Submitted but not decided. Their amounts are held so a second claim can't
 * spend the same money. Released on rejection, settled on final approval.
 */
export const HOLD_CLAIM_STATUSES: readonly string[] = [
	CLAIM_STATUS.IN_PROGRESS,
	CLAIM_STATUS.RECOMMENDED_FOR_PAYMENT,
	CLAIM_STATUS.CLARIFICATION_REQUESTED,
];

/** Claims an approver (Approver or TCS) can act on right now. */
export const IN_REVIEW_STATUSES: readonly string[] = [
	CLAIM_STATUS.IN_PROGRESS,
	CLAIM_STATUS.RECOMMENDED_FOR_PAYMENT,
];

/** Waiting on someone (employee or an approver). */
export const PENDING_CLAIM_STATUSES: readonly string[] = [
	CLAIM_STATUS.AWAITING_EX_EMPLOYEE,
	CLAIM_STATUS.IN_PROGRESS,
	CLAIM_STATUS.RECOMMENDED_FOR_PAYMENT,
	CLAIM_STATUS.CLARIFICATION_REQUESTED,
];

/** Human labels, used in exports, PDFs and emails. */
export const CLAIM_STATUS_LABELS: Record<string, string> = {
	AWAITING_EX_EMPLOYEE: "Awaiting employee",
	IN_PROGRESS: "Pending with approver",
	RECOMMENDED_FOR_PAYMENT: "Recommended for payment",
	CLARIFICATION_REQUESTED: "Clarification requested",
	APPROVED: "Approved for payment",
	REJECTED: "Rejected",
	CLOSED: "Closed",
	EXPIRED: "Expired",
};

export const claimStatusLabel = (status?: string | null): string =>
	CLAIM_STATUS_LABELS[String(status ?? "")] ?? String(status ?? "");

// ── Listing status filters ───────────────────────────────────────────────────

/**
 * Values the listing / export `status` query accepts besides a plain status.
 *   PENDING  every claim still waiting on someone
 *   OVERDUE  in review and past the approval SLA
 */
export const STATUS_FILTER_GROUPS = {
	PENDING: PENDING_CLAIM_STATUSES,
} as const;

export const OVERDUE_STATUS_FILTER = "OVERDUE";

// ── Grades with no limit ─────────────────────────────────────────────────────

/**
 * Grades with no annual limit: every bill is processed whatever the amount,
 * and the retiree is never shown a balance, only their past claims.
 * Override with MEDICLAIM_UNLIMITED_GRADES="MD,XYZ" (comma separated).
 */
// Read lazily: process.env may be loaded (dotenv) after this module is imported.
export const getUnlimitedGrades = (): string[] =>
	(process.env.MEDICLAIM_UNLIMITED_GRADES ?? "MD")
		.split(",")
		.map((grade) => grade.trim().toUpperCase())
		.filter(Boolean);

export const isUnlimitedGrade = (grade?: string | null): boolean =>
	getUnlimitedGrades().includes(String(grade ?? "").trim().toUpperCase());

// ── Bills ────────────────────────────────────────────────────────────────────

/** Only bills dated within this many months before submission are accepted. */
export const BILL_MAX_AGE_MONTHS = 3;

// ── Approval SLA ─────────────────────────────────────────────────────────────

/**
 * Working days an approval stage may take. The clock starts when the claim is
 * submitted and starts again each time it moves to the next stage.
 */
export const APPROVAL_SLA_WORKING_DAYS = 3;

/** Minimum gap between two manual "expedite" reminders on one claim. */
export const getReminderCooldownMinutes = (): number => {
	const value = Number(process.env.MEDICLAIM_REMINDER_COOLDOWN_MINUTES ?? 120);
	return Number.isFinite(value) && value >= 0 ? value : 120;
};

// ── Line-item review ─────────────────────────────────────────────────────────

export const LINE_DECISION = {
	APPROVED: "APPROVED",
	REJECTED: "REJECTED",
} as const;

export type LineDecision = (typeof LINE_DECISION)[keyof typeof LINE_DECISION];

/**
 * Reasons an approver picks from (the "Remarks" dropdown). OTHER needs free
 * text. Keep in sync with REMARK_OPTIONS on the frontend.
 */
export const REMARK_OPTIONS: ReadonlyArray<{ code: string; label: string }> = [
	{ code: "BILL_BEYOND_3_MONTHS", label: "Bill beyond 3 months" },
	{ code: "DUPLICATE_BILL", label: "Duplicate bill" },
	{ code: "BILL_NOT_LEGIBLE", label: "Bill not legible" },
	{ code: "NOT_COVERED", label: "Not covered under the scheme" },
	{ code: "PRESCRIPTION_MISSING", label: "Prescription missing" },
	{ code: "AMOUNT_MISMATCH", label: "Amount does not match the bill" },
	{ code: "PARTIALLY_ADMISSIBLE", label: "Partially admissible" },
	{ code: "OTHER", label: "Other" },
];

export const remarkLabel = (code?: string | null): string | null =>
	REMARK_OPTIONS.find((option) => option.code === code)?.label ?? null;

export const MAX_REMARKS_LENGTH = 500;
export const MIN_REASON_LENGTH = 3;
export const MAX_REASON_LENGTH = 1000;

// ── Activity log actions added with the line-item review ─────────────────────

export const MEDICAL_ACTIONS = {
	LINE_ITEMS_REVIEWED: "MEDICAL_CLAIM_LINE_ITEMS_REVIEWED",
	RECOMMENDED: "MEDICAL_CLAIM_RECOMMENDED",
	REJECTED: "REJECTED",
	REMINDER_SENT: "MEDICAL_CLAIM_REMINDER_SENT",
	SLA_ESCALATED: "MEDICAL_CLAIM_SLA_ESCALATED",
	PROFILE_COMPLETED: "MEDICAL_PROFILE_COMPLETED",
	PROFILE_MOBILE_CHANGED: "MEDICAL_PROFILE_MOBILE_CHANGED",
} as const;
