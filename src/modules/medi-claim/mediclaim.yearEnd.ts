import {
	financialYearLabel,
	getFinancialYearBounds,
	getFinancialYearStartYear,
} from "./mediclaim.sublimits";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.yearEnd.ts
//
// Year-end rules for medical claims. Pure functions, no DB access.
//
//   Initiation  only gives the retiree access. It moves no money.
//   Submission  is when a claim starts to count. Its financial year is fixed at
//               its FIRST submission and stored in claim.meta.eligibilityYear.
//               Approval or clarification in the next year does not move it.
//   Reminders   a daily job emails retirees who have not submitted, and tells
//               HR and administrators in the app, on YEAR_END_REMINDER_DAYS.
//   Expiry      a claim still waiting for the retiree when its year ends is
//               marked EXPIRED. HR starts it again from the new year's list.
//
// Nothing is blocked before the year ends. Days are counted in IST; the year
// ends at IST midnight of 1 April.
// ─────────────────────────────────────────────────────────────────────────────

/** Days before the year ends on which reminders go out (31 March = 1 day left). */
export const YEAR_END_REMINDER_DAYS: readonly number[] = [15, 7, 3, 1];

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;

/** "YYYY-MM-DD" of an instant, as a calendar date in IST. */
const istDate = (instant: Date): string =>
	new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

export interface YearEndState {
	/** Start year of the current financial year (2026 = Apr 2026 to Mar 2027). */
	financialYear: number;
	financialYearLabel: string;
	/** Last day of the year, "YYYY-MM-DD" (31 March, IST). */
	lastDay: string;
	/** Whole days left including today (31 March = 1). */
	daysLeft: number;
	/** The reminder period has started. */
	warning: boolean;
}

export function getYearEndState(ref: Date = new Date()): YearEndState {
	const { end } = getFinancialYearBounds(ref);
	const startYear = getFinancialYearStartYear(ref);
	const daysLeft = Math.max(1, Math.ceil((end.getTime() - ref.getTime()) / DAY_MS));
	return {
		financialYear: startYear,
		financialYearLabel: financialYearLabel(startYear),
		lastDay: istDate(new Date(end.getTime() - DAY_MS)),
		daysLeft,
		warning: daysLeft <= Math.max(...YEAR_END_REMINDER_DAYS),
	};
}

/**
 * Which reminder is due today for a claim?
 *   sent  the reminder days already sent for this claim
 * `send` is the reminder to send now (null when nothing is due) and `mark` is
 * every reminder day to record as sent. If the job missed a few days, only ONE
 * email goes out, and the skipped days are marked so they are not sent later.
 */
export function dueReminder(
	daysLeft: number,
	sent: readonly number[],
): { send: number | null; mark: number[] } {
	const due = YEAR_END_REMINDER_DAYS.filter(
		(day) => day >= daysLeft && !sent.includes(day),
	);
	if (due.length === 0) return { send: null, mark: [] };
	return { send: Math.min(...due), mark: due };
}

/**
 * A flat shape on purpose: a union on `allowed` does not narrow when the
 * project compiles without strictNullChecks.
 */
export interface SubmissionDecision {
	allowed: boolean;
	reason: "EXPIRED" | null;
	status: number;
	message: string;
}

/** May this claim be submitted for the first time right now? Only an ended year blocks it. */
export function decideFirstSubmission(input: {
	ref?: Date;
	claimFinancialYear: number;
}): SubmissionDecision {
	const state = getYearEndState(input.ref ?? new Date());
	if (state.financialYear > input.claimFinancialYear) {
		return {
			allowed: false,
			reason: "EXPIRED" as const,
			status: 410,
			message: `This claim was started for ${financialYearLabel(input.claimFinancialYear)}, which has ended. Please contact HR to start a new claim.`,
		};
	}
	return { allowed: true, reason: null, status: 200, message: "" };
}

// ── claim.meta ───────────────────────────────────────────────────────────────

export interface ClaimMeta {
	v: 1;
	/** FY start year the claim counts in. Set at the first submission. */
	eligibilityYear?: number;
	/** Year-end reminder days already sent to the retiree. */
	yearEndReminders?: number[];
	[key: string]: unknown;
}

/** Reads claim.meta defensively; anything unexpected is dropped. */
export function readClaimMeta(raw: unknown): ClaimMeta {
	const source =
		raw && typeof raw === "object" && !Array.isArray(raw)
			? (raw as Record<string, unknown>)
			: {};
	const meta: ClaimMeta = { ...source, v: 1 };
	if (!Number.isInteger(meta.eligibilityYear)) delete meta.eligibilityYear;
	if (
		!Array.isArray(meta.yearEndReminders) ||
		!meta.yearEndReminders.every((day) => Number.isInteger(day))
	) {
		delete meta.yearEndReminders;
	}
	return meta;
}

/** Merges a patch into claim.meta without losing keys other features wrote. */
export function mergeClaimMeta(raw: unknown, patch: Partial<ClaimMeta>): ClaimMeta {
	return { ...readClaimMeta(raw), ...patch, v: 1 };
}
