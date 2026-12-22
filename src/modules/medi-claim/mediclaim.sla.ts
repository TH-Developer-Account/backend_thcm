import { APPROVAL_SLA_WORKING_DAYS } from "./mediclaim.constants";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.sla.ts
//
// Approval SLA maths. PURE (no DB), so it can be unit-tested and used by both
// the API (claim detail / listing) and the hourly escalation job.
//
// Rule (confirmed Dec 2026): an approval stage has 3 WORKING days. The clock
// starts when the claim is submitted and starts again at each stage.
//
// Working day = a weekday in MEDICLAIM_WORKING_WEEKDAYS (default Mon–Fri,
// 1..5, Sunday = 0) that is not listed in MEDICLAIM_HOLIDAYS
// ("2027-01-26,2027-03-14"). Days are judged in IST.
//
// A stage started at 4 pm on a Friday is due at 4 pm the next Wednesday.
// ─────────────────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;
/** Safety bound for the day loops (a long holiday list can't hang a request). */
const MAX_LOOP_DAYS = 120;

/** "YYYY-MM-DD" of an instant, as a calendar date in IST. */
export const istYmd = (instant: Date): string =>
	new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

const istWeekday = (instant: Date): number =>
	new Date(instant.getTime() + IST_OFFSET_MS).getUTCDay();

const readWorkingWeekdays = (): Set<number> => {
	const raw = process.env.MEDICLAIM_WORKING_WEEKDAYS ?? "1,2,3,4,5";
	const days = raw
		.split(",")
		.map((value) => Number(value.trim()))
		.filter((value) => Number.isInteger(value) && value >= 0 && value <= 6);
	return new Set(days.length ? days : [1, 2, 3, 4, 5]);
};

const readHolidays = (): Set<string> =>
	new Set(
		(process.env.MEDICLAIM_HOLIDAYS ?? "")
			.split(",")
			.map((value) => value.trim())
			.filter((value) => /^\d{4}-\d{2}-\d{2}$/.test(value)),
	);

export function isWorkingDay(instant: Date): boolean {
	return (
		readWorkingWeekdays().has(istWeekday(instant)) &&
		!readHolidays().has(istYmd(instant))
	);
}

/** `start` moved forward by `days` working days (same time of day). */
export function addWorkingDays(start: Date, days: number): Date {
	let cursor = new Date(start.getTime());
	let counted = 0;
	for (let step = 0; counted < days && step < MAX_LOOP_DAYS; step++) {
		cursor = new Date(cursor.getTime() + DAY_MS);
		if (isWorkingDay(cursor)) counted += 1;
	}
	return cursor;
}

/** `end` moved back by `days` working days — the mirror of addWorkingDays. */
export function subtractWorkingDays(end: Date, days: number): Date {
	let cursor = new Date(end.getTime());
	let counted = 0;
	for (let step = 0; counted < days && step < MAX_LOOP_DAYS; step++) {
		cursor = new Date(cursor.getTime() - DAY_MS);
		if (isWorkingDay(cursor)) counted += 1;
	}
	return cursor;
}

/** Whole working days passed since `start` (0 on the day it started). */
export function workingDaysBetween(start: Date, end: Date): number {
	if (end.getTime() <= start.getTime()) return 0;
	let cursor = new Date(start.getTime());
	let counted = 0;
	for (let step = 0; step < MAX_LOOP_DAYS; step++) {
		cursor = new Date(cursor.getTime() + DAY_MS);
		if (cursor.getTime() > end.getTime()) break;
		if (isWorkingDay(cursor)) counted += 1;
	}
	return counted;
}

export interface StageSla {
	/** When the clock started for the current stage (ISO). */
	startedAt: string;
	/** startedAt + SLA working days (ISO). */
	dueAt: string;
	/** Working days allowed per stage. */
	slaWorkingDays: number;
	/** Working days used so far. */
	workingDaysElapsed: number;
	/** Working days left (0 once due). */
	workingDaysLeft: number;
	overdue: boolean;
}

export function computeStageSla(
	startedAt: Date,
	now: Date = new Date(),
	slaWorkingDays: number = APPROVAL_SLA_WORKING_DAYS,
): StageSla {
	const due = addWorkingDays(startedAt, slaWorkingDays);
	const elapsed = workingDaysBetween(startedAt, now);
	return {
		startedAt: startedAt.toISOString(),
		dueAt: due.toISOString(),
		slaWorkingDays,
		workingDaysElapsed: elapsed,
		workingDaysLeft: Math.max(slaWorkingDays - elapsed, 0),
		overdue: now.getTime() > due.getTime(),
	};
}

/**
 * The latest stage start that is still inside the SLA. A stage that started
 * BEFORE this instant is overdue now. Used to filter "overdue" in SQL.
 */
export function overdueStartedBefore(
	now: Date = new Date(),
	slaWorkingDays: number = APPROVAL_SLA_WORKING_DAYS,
): Date {
	return subtractWorkingDays(now, slaWorkingDays);
}
