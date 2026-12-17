import ApiError from "@shared/utils/apiError";
import { BILL_MAX_AGE_MONTHS, LINE_DECISION, type LineDecision } from "./mediclaim.constants";
import { istYmd } from "./mediclaim.sla";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.billRules.ts
//
// PURE rules about individual bills (no DB):
//   - Bill date window: only bills dated within the last 3 months are accepted,
//     never a future date. Judged in IST against the submission date.
//   - Bill meta: the per-line review decision (approved / rejected), the
//     remark reason and the review history live in MedicalClaimBill.meta
//     (no schema change). A rejected line has approved = false and
//     approvedClaimAmount = 0, so every existing total already ignores it.
// ─────────────────────────────────────────────────────────────────────────────

// ── Bill date window ─────────────────────────────────────────────────────────

const pad = (value: number) => String(value).padStart(2, "0");

/** "2026-05-31" minus 3 months = "2026-02-28" (clamped to the month's last day). */
export function subtractMonthsYmd(ymd: string, months: number): string {
	const [year, month, day] = ymd.split("-").map(Number);
	const target = new Date(Date.UTC(year, month - 1 - months, 1));
	const lastDay = new Date(
		Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
	).getUTCDate();
	return `${target.getUTCFullYear()}-${pad(target.getUTCMonth() + 1)}-${pad(
		Math.min(day, lastDay),
	)}`;
}

export interface BillDateWindow {
	/** Earliest accepted bill date, inclusive (YYYY-MM-DD). */
	min: string;
	/** Latest accepted bill date, inclusive: the submission day (YYYY-MM-DD). */
	max: string;
}

/** The accepted bill dates for a claim submitted on `reference` (IST). */
export function getBillDateWindow(reference: Date = new Date()): BillDateWindow {
	const max = istYmd(reference);
	return { min: subtractMonthsYmd(max, BILL_MAX_AGE_MONTHS), max };
}

const toYmd = (value: unknown): string | null => {
	if (!value) return null;
	const text = value instanceof Date ? value.toISOString() : String(value);
	const ymd = text.slice(0, 10);
	return /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? ymd : null;
};

const formatYmd = (ymd: string): string => {
	const [year, month, day] = ymd.split("-").map(Number);
	return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString("en-IN", {
		day: "numeric",
		month: "short",
		year: "numeric",
		timeZone: "UTC",
	});
};

/**
 * Every bill needs a date inside the window. Throws one 400 that names each
 * bill that is out, so the retiree can fix them all at once.
 */
export function assertBillDatesAllowed(
	bills: Array<{ billDate?: unknown; billNo?: string | null; claimHead?: unknown }>,
	reference: Date = new Date(),
): void {
	const window = getBillDateWindow(reference);
	const problems: string[] = [];

	bills.forEach((bill, index) => {
		const label = bill.billNo ? `Bill ${bill.billNo}` : `Bill #${index + 1}`;
		const ymd = toYmd(bill.billDate);
		if (!ymd) {
			problems.push(`${label}: the bill date is required`);
		} else if (ymd > window.max) {
			problems.push(`${label}: future-dated bills are not accepted`);
		} else if (ymd < window.min) {
			problems.push(
				`${label}: dated ${formatYmd(ymd)}, older than ${BILL_MAX_AGE_MONTHS} months`,
			);
		}
	});

	if (problems.length) {
		throw new ApiError(
			400,
			`Only bills dated from ${formatYmd(window.min)} to ${formatYmd(window.max)} (the last ${BILL_MAX_AGE_MONTHS} months) are accepted. ${problems.join("; ")}.`,
		);
	}
}

// ── Bill meta (review decision + history) ────────────────────────────────────

export interface BillReview {
	stageOrder: number;
	stageName: string | null;
	iteration: number;
	decision: LineDecision;
	approvedAmount: number;
	remarkCode: string | null;
	remarks: string | null;
	byId: string;
	byName: string | null;
	/** true for TCS (external approver). */
	external: boolean;
	at: string;
}

export interface BillMeta {
	v: 1;
	/** Current decision on this line; null / absent = not decided. */
	decision?: LineDecision | null;
	/** Reason picked from the remarks dropdown (REMARK_OPTIONS code). */
	remarkCode?: string | null;
	/** Stage + workflow iteration that rejected the line (locks it for later stages). */
	rejectedAtStage?: number | null;
	rejectedIteration?: number | null;
	/** Every decision ever recorded on this line, oldest first. */
	reviews?: BillReview[];
	[key: string]: unknown;
}

/** Reads bill.meta defensively; anything unexpected is dropped. */
export function readBillMeta(raw: unknown): BillMeta {
	const source =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const meta: BillMeta = { ...source, v: 1 };
	if (
		meta.decision !== LINE_DECISION.APPROVED &&
		meta.decision !== LINE_DECISION.REJECTED
	) {
		meta.decision = null;
	}
	if (!Array.isArray(meta.reviews)) meta.reviews = [];
	return meta;
}

/** Merges a patch into bill.meta without losing keys other features wrote. */
export function mergeBillMeta(raw: unknown, patch: Partial<BillMeta>): BillMeta {
	return { ...readBillMeta(raw), ...patch, v: 1 };
}

export const isBillRejected = (raw: unknown): boolean =>
	readBillMeta(raw).decision === LINE_DECISION.REJECTED;

/**
 * A line rejected by an EARLIER stage of the same workflow iteration is final
 * for the later stages: TCS sees it highlighted but can't approve it again.
 * (A clarification starts a new iteration and clears every decision.)
 */
export function isBillLockedForStage(
	raw: unknown,
	stageOrder: number,
	iteration: number,
): boolean {
	const meta = readBillMeta(raw);
	return (
		meta.decision === LINE_DECISION.REJECTED &&
		meta.rejectedIteration === iteration &&
		typeof meta.rejectedAtStage === "number" &&
		meta.rejectedAtStage < stageOrder
	);
}
