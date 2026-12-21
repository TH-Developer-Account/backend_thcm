// Dealer Audit: quarter windows, reminder dates, cut-off times and grading.
//
// Pure functions: no database, no clock. Callers pass the dates they need.
// Calendar dates are "YYYY-MM-DD" and are worked out in UTC so the server's
// timezone never moves a date. Cut-off instants carry the IST offset.
//
// Quarters (agreed 2026-12-14, changeable here only):
//   Q1 Jan–Apr, Q2 May–Aug, Q3 Sep–Dec. Due date = last day of the quarter.
// Period labels for generated audits are "YYYY-Qn", e.g. "2026-Q3".

// ── Grading ───────────────────────────────────────────────────────────

export const MAX_AUDIT_SCORE = 150;

/** A dealer who does not submit is scored 0, which is always graded Poor. */
export const NOT_SUBMITTED_SCORE = 0;

export type AuditGrade = "GOOD" | "AVERAGE" | "POOR";

/** Bands from the infra audit sheet. Scores are whole numbers, so there are no gaps. */
export const GRADE_BANDS: ReadonlyArray<{
	grade: AuditGrade;
	min: number;
	max: number;
}> = [
	{ grade: "GOOD", min: 120, max: MAX_AUDIT_SCORE },
	{ grade: "AVERAGE", min: 70, max: 119 },
	{ grade: "POOR", min: 0, max: 69 },
];

/** Throws unless the score is a whole number between 0 and MAX_AUDIT_SCORE. */
export function assertWholeScore(score: number): number {
	if (!Number.isInteger(score)) {
		throw new RangeError(`Score must be a whole number, got ${score}.`);
	}
	if (score < 0 || score > MAX_AUDIT_SCORE) {
		throw new RangeError(
			`Score must be between 0 and ${MAX_AUDIT_SCORE}, got ${score}.`,
		);
	}
	return score;
}

export function gradeForScore(score: number): AuditGrade {
	assertWholeScore(score);
	const band = GRADE_BANDS.find((b) => score >= b.min && score <= b.max);
	if (!band) {
		// Unreachable while the bands cover 0..MAX_AUDIT_SCORE.
		throw new RangeError(`No grade band for score ${score}.`);
	}
	return band.grade;
}

/** One grade band, as stored in a checklist template's gradeBands JSON column. */
export type GradeBand = { grade: AuditGrade; min: number; max: number };

const GRADE_NAMES: readonly string[] = ["GOOD", "AVERAGE", "POOR"];

const isGradeBand = (value: unknown): boolean => {
	if (typeof value !== "object" || value === null) return false;
	const band = value as Record<string, unknown>;
	return (
		typeof band.grade === "string" &&
		GRADE_NAMES.includes(band.grade) &&
		typeof band.min === "number" &&
		typeof band.max === "number" &&
		band.min <= band.max
	);
};

/**
 * The bands to grade with: the template's gradeBands JSON when it is a valid list,
 * otherwise the agreed default bands. Always a plain copy, so it can be stored as
 * a snapshot with the result.
 */
export function resolveGradeBands(value: unknown): GradeBand[] {
	const source: readonly unknown[] =
		Array.isArray(value) && value.length > 0 && value.every(isGradeBand)
			? value
			: GRADE_BANDS;
	return source.map((band) => {
		const { grade, min, max } = band as GradeBand;
		return { grade, min, max };
	});
}

/** Grade for a whole-number score under the given bands. Null when no band covers it. */
export function gradeFor(score: number, bands: unknown = null): AuditGrade | null {
	const band = resolveGradeBands(bands).find(
		(candidate) => score >= candidate.min && score <= candidate.max,
	);
	return band ? band.grade : null;
}

/**
 * Grade for a score out of any maximum. The grade bands are written for a total
 * of MAX_AUDIT_SCORE, so a score out of a different total (a 10 point checklist,
 * say) is scaled to that total first. Without this, 10/10 graded as Poor.
 */
export function gradeForTotal(
	score: number,
	maxScore: number,
	bands: unknown = null,
): AuditGrade | null {
	const scaled =
		maxScore > 0 && maxScore !== MAX_AUDIT_SCORE
			? Math.round((score / maxScore) * MAX_AUDIT_SCORE)
			: score;
	return gradeFor(scaled, bands);
}

/** Final result of an audit. A dealer who did not submit scores 0 (grade Poor). */
export function finalScoreFor(input: {
	submitted: boolean;
	score: number | null;
}): { score: number; grade: AuditGrade } {
	if (!input.submitted) {
		return { score: NOT_SUBMITTED_SCORE, grade: gradeForScore(0) };
	}
	if (input.score === null) {
		throw new RangeError("A submitted audit needs a score.");
	}
	return { score: input.score, grade: gradeForScore(input.score) };
}

// ── Dates ─────────────────────────────────────────────────────────────

const MONTH_SHORT = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

export const IST_OFFSET = "+05:30";

const pad2 = (n: number) => String(n).padStart(2, "0");

export function isoDate(year: number, month: number, day: number): string {
	return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Adds calendar days to an ISO date, in UTC. */
export function addDays(iso: string, days: number): string {
	const d = new Date(`${iso}T00:00:00Z`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday. Monday is 1. */
export function weekdayOf(iso: string): number {
	return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

export function lastDayOfMonth(year: number, month: number): number {
	// Month is 1-based. Day 0 of the next month is the last day of this one.
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The India calendar date ("YYYY-MM-DD") of an instant. */
export function indiaDateOf(date: Date): string {
	return new Date(date.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

// ── Quarters ──────────────────────────────────────────────────────────

export interface QuarterWindow {
	/** 1–12, inclusive. Windows must not cross a year end. */
	startMonth: number;
	endMonth: number;
}

export const QUARTER_WINDOWS: readonly QuarterWindow[] = [
	{ startMonth: 1, endMonth: 4 },
	{ startMonth: 5, endMonth: 8 },
	{ startMonth: 9, endMonth: 12 },
];

export interface AuditQuarter {
	year: number;
	/** Position in QUARTER_WINDOWS, 0-based. The period number is index + 1. */
	index: number;
	startMonth: number;
	endMonth: number;
	label: string;
	/** First day of the quarter. */
	startDate: string;
	/** Last day of the quarter. This is the due date. */
	endDate: string;
}

export function buildQuarter(
	year: number,
	index: number,
	windows: readonly QuarterWindow[] = QUARTER_WINDOWS,
): AuditQuarter {
	const w = windows[index];
	if (!w) {
		throw new RangeError(`No quarter at index ${index}.`);
	}
	if (w.startMonth > w.endMonth) {
		throw new RangeError("A quarter window cannot cross a year end.");
	}
	return {
		year,
		index,
		startMonth: w.startMonth,
		endMonth: w.endMonth,
		label: `${MONTH_SHORT[w.startMonth - 1]}–${MONTH_SHORT[w.endMonth - 1]} ${year}`,
		startDate: isoDate(year, w.startMonth, 1),
		endDate: isoDate(year, w.endMonth, lastDayOfMonth(year, w.endMonth)),
	};
}

/** The quarter that contains an India calendar date ("YYYY-MM-DD"). */
export function quarterFor(
	iso: string,
	windows: readonly QuarterWindow[] = QUARTER_WINDOWS,
): AuditQuarter {
	const [year, month] = iso.split("-").map(Number);
	const index = windows.findIndex(
		(w) => month >= w.startMonth && month <= w.endMonth,
	);
	if (index < 0) {
		throw new RangeError(`No quarter covers ${iso}.`);
	}
	return buildQuarter(year, index, windows);
}

/** Period label for a quarter, e.g. "2026-Q3". */
export function periodLabelFor(quarter: AuditQuarter): string {
	return `${quarter.year}-Q${quarter.index + 1}`;
}

/** Quarter that is current on the given instant (India time). */
export function currentQuarter(now: Date): AuditQuarter {
	return quarterFor(indiaDateOf(now));
}

/**
 * Quarter from a stored "YYYY-Qn" label. Returns null for labels that do not
 * fit the current windows (older calendar labels such as "2026-Q4").
 */
export function quarterFromLabel(label: string | null): AuditQuarter | null {
	const match = /^(\d{4})-Q(\d)$/.exec(label ?? "");
	if (!match) return null;
	const index = Number(match[2]) - 1;
	if (index < 0 || index >= QUARTER_WINDOWS.length) return null;
	return buildQuarter(Number(match[1]), index);
}

/** Quarter from a cycle row (periodYear, periodQuarter 1–3). */
export function quarterFromCycle(
	periodYear: number | null,
	periodQuarter: number | null,
): AuditQuarter | null {
	if (periodYear === null || periodQuarter === null) return null;
	const index = periodQuarter - 1;
	if (index < 0 || index >= QUARTER_WINDOWS.length) return null;
	return buildQuarter(periodYear, index);
}

// ── Due date and cut-off ──────────────────────────────────────────────

/** Due date never moves for holidays: it is the quarter's last day. */
export function quarterDueDate(quarter: AuditQuarter): string {
	return quarter.endDate;
}

/** Default due date: the quarter's last day, minus the configured days. */
export function defaultDueDate(quarter: AuditQuarter, daysBefore = 0): string {
	return addDays(quarter.endDate, -Math.max(0, daysBefore));
}

export interface CutOffTimes {
	/** Last moment a dealer can submit (IST). */
	dueAt: Date;
	/** When the not-submitted rule runs: 00:05 IST the day after the quarter ends. */
	zeroScoreAt: Date;
}

export function cutOffTimes(
	quarter: AuditQuarter,
	daysBefore = 0,
): CutOffTimes {
	const due = defaultDueDate(quarter, daysBefore);
	return {
		dueAt: new Date(`${due}T23:59:59${IST_OFFSET}`),
		zeroScoreAt: new Date(`${addDays(due, 1)}T00:05:00${IST_OFFSET}`),
	};
}

/** When the not-submitted rule runs for a due instant: 00:05 IST the next day. */
export function zeroScoreAtFor(dueAt: Date): Date {
	return new Date(`${addDays(indiaDateOf(dueAt), 1)}T00:05:00${IST_OFFSET}`);
}

// ── Reminders ─────────────────────────────────────────────────────────

export type ReminderKind = "MONTHLY" | "WEEKLY" | "DAILY";

export interface ReminderDate {
	date: string;
	kind: ReminderKind;
}

export interface WorkingDayRule {
	/** Sat and Sun are skipped when true. */
	skipWeekends: boolean;
	/** ISO dates of company or public holidays. */
	holidays: ReadonlySet<string>;
}

export function isWorkingDay(iso: string, rule: WorkingDayRule): boolean {
	if (rule.skipWeekends) {
		const day = weekdayOf(iso);
		if (day === 0 || day === 6) return false;
	}
	return !rule.holidays.has(iso);
}

/** Higher number wins when two reminders land on the same date. */
const KIND_PRIORITY: Record<ReminderKind, number> = {
	MONTHLY: 1,
	WEEKLY: 2,
	DAILY: 3,
};

/** Monday to Friday, no holidays. Holidays are not observed. */
export const WEEKDAYS_ONLY: WorkingDayRule = {
	skipWeekends: true,
	holidays: new Set<string>(),
};

/**
 * The instant `days` working days after `from`, at the same time of day. Weekends
 * are skipped and holidays are not observed. Seven working days from a Friday
 * falls on the Tuesday of the following week.
 */
export function addWorkingDays(from: Date, days: number): Date {
	const DAY_MS = 86_400_000;
	let date = from;
	let remaining = days;
	while (remaining > 0) {
		date = new Date(date.getTime() + DAY_MS);
		if (isWorkingDay(indiaDateOf(date), WEEKDAYS_ONLY)) remaining -= 1;
	}
	return date;
}

/**
 * Working days from `now` to `deadline`, counted in India time. Zero on the same
 * day, negative when the deadline has passed. A deadline on the next working day is
 * 1, even if it falls across a weekend.
 */
export function workingDaysUntil(deadline: Date, now: Date): number {
	const from = indiaDateOf(now);
	const to = indiaDateOf(deadline);
	if (from === to) return 0;
	const step = to > from ? 1 : -1;
	let cursor = from;
	let count = 0;
	while (cursor !== to) {
		cursor = addDays(cursor, step);
		if (isWorkingDay(cursor, WEEKDAYS_ONLY)) count += step;
	}
	return count;
}

/** The date itself when it is a working day, otherwise the next working day. */
export function nextWorkingDay(iso: string, rule: WorkingDayRule): string {
	let day = iso;
	// A working day is never more than a few days away; the bound stops a rule with none.
	for (let i = 0; i < 14 && !isWorkingDay(day, rule); i += 1) {
		day = addDays(day, 1);
	}
	return day;
}

/**
 * Reminder dates for one audit in a quarter.
 *  - MONTHLY: the 1st of each month after the assignment month, inside the quarter.
 *  - WEEKLY:  every Monday in the quarter's last month, before the daily window.
 *  - DAILY:   every day in the quarter's last 7 days, up to the due date.
 *
 * Dates before assignedOn are dropped. Reminders fall on working days only: a
 * date that lands on a weekend moves to the next Monday. Pass a rule with
 * skipWeekends false to keep every calendar day.
 * Each date appears once, with the strongest kind.
 */
export function reminderSchedule(
	assignedOn: string,
	quarter: AuditQuarter,
	workingDays: WorkingDayRule = WEEKDAYS_ONLY,
): ReminderDate[] {
	const byDate = new Map<string, ReminderKind>();
	const add = (date: string, kind: ReminderKind) => {
		if (date < assignedOn || date > quarter.endDate) return;
		const current = byDate.get(date);
		if (!current || KIND_PRIORITY[kind] > KIND_PRIORITY[current]) {
			byDate.set(date, kind);
		}
	};

	const assignedMonth = assignedOn.slice(0, 7);
	for (let m = quarter.startMonth; m <= quarter.endMonth; m += 1) {
		const first = isoDate(quarter.year, m, 1);
		if (first.slice(0, 7) > assignedMonth) add(first, "MONTHLY");
	}

	const dailyStart = addDays(quarter.endDate, -6);
	const lastMonthStart = isoDate(quarter.year, quarter.endMonth, 1);
	for (let d = lastMonthStart; d < dailyStart; d = addDays(d, 1)) {
		if (weekdayOf(d) === 1) add(d, "WEEKLY");
	}

	for (let d = dailyStart; d <= quarter.endDate; d = addDays(d, 1)) {
		add(d, "DAILY");
	}

	// Non-working dates move to the next working day. Two reminders that land on
	// the same day keep the stronger kind.
	const onWorkingDays = new Map<string, ReminderKind>();
	for (const [date, kind] of byDate) {
		const day = nextWorkingDay(date, workingDays);
		if (day > quarter.endDate) continue;
		const current = onWorkingDays.get(day);
		if (!current || KIND_PRIORITY[kind] > KIND_PRIORITY[current]) {
			onWorkingDays.set(day, kind);
		}
	}

	return [...onWorkingDays.entries()]
		.map(([date, kind]) => ({ date, kind }))
		.sort((a, b) => a.date.localeCompare(b.date));
}
