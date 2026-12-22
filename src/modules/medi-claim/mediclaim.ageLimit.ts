import ApiError from "@shared/utils/apiError";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.ageLimit.ts (Dec 2026)
//
// TM grades: a retiree must be TM_MAX_AGE or younger on the reference date
// (the initiation date). The date of birth is captured in the retiree profile.
// Every date here is handled in UTC so the answer doesn't depend on the server
// time zone.
// ─────────────────────────────────────────────────────────────────────────────

export const TM_MAX_AGE = 70;

/** TM, TM-1, TM-3 … (the same prefix rule the EG grades use). */
export const isTmGrade = (grade: string | null | undefined): boolean =>
	/^TM/i.test((grade ?? "").trim());

/** Whole years between a date of birth and a reference date (UTC). */
export function ageOn(dob: Date, on: Date): number {
	let age = on.getUTCFullYear() - dob.getUTCFullYear();
	const monthDiff = on.getUTCMonth() - dob.getUTCMonth();
	if (monthDiff < 0 || (monthDiff === 0 && on.getUTCDate() < dob.getUTCDate())) {
		age -= 1;
	}
	return age;
}

/** Parses a YYYY-MM-DD date of birth. Returns null when it is not a real date. */
export function parseDateOfBirth(value: unknown): Date | null {
	const text = String(value ?? "").trim();
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const date = new Date(Date.UTC(year, month - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		return null;
	}
	return date;
}

/** Throws 400 when a TM retiree is over the limit on the reference date. */
export function assertTmAgeWithin(
	grade: string | null | undefined,
	dob: Date,
	onDate: Date,
): void {
	if (!isTmGrade(grade)) return;
	if (ageOn(dob, onDate) > TM_MAX_AGE) {
		throw new ApiError(
			400,
			`TM grade retirees must be ${TM_MAX_AGE} or younger on the initiation date, so this claim can't be processed.`,
		);
	}
}
