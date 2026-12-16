import ApiError from "@shared/utils/apiError";
import {
	getFinancialYearStartYear,
	financialYearLabel,
	normalizePatient,
	OPHTHALMIC_CLAIM_HEAD,
} from "./mediclaim.sublimits";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.enrollment.helper.ts
//
// Pure helpers for the yearly retiree enrollment list (no DB access, so they
// can be unit-tested on their own): normalisers, Excel-row validation, the
// financial-year rules and the spouse-cover guard.
//
// Identity rules (decided with the business):
//   ticketNumber  never changes  → unique per financial year
//   mobile        never changes  → unique per financial year (Guest login key)
//   email         can change     → NOT unique
//   grade         never changes  → informational
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_ENROLLMENT_ROWS = 1000;

/**
 * When true, claims can only be initiated for retirees who are on the list for
 * the current financial year. Read at call time so it can be flipped by
 * restarting with a new env value. Turn it on only after the list is imported.
 */
export const isEnrollmentEnforced = (): boolean =>
	process.env.MEDICAL_ENROLLMENT_ENFORCED === "true";

export const getCurrentFinancialYear = (ref: Date = new Date()): number =>
	getFinancialYearStartYear(ref);

export { financialYearLabel };

// ── normalisers ──────────────────────────────────────────────────────────────

export const normalizeTicket = (value: unknown): string =>
	String(value ?? "")
		.trim()
		.toUpperCase();

export const normalizeEmail = (value: unknown): string =>
	String(value ?? "")
		.trim()
		.toLowerCase();

/** 10-digit Indian mobile starting 6-9; accepts +91 / 91 / 0 prefixes and separators. */
export function normalizeMobile(value: unknown): string | null {
	let digits = String(value ?? "").replace(/\D/g, "");
	if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
	else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
	return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

const YES = new Set(["yes", "y", "true", "1", "paid", "covered"]);
const NO = new Set(["no", "n", "false", "0", "unpaid", "notcovered"]);

/** true / false, or null when the cell is blank. undefined = not understood. */
export function parseYesNo(value: unknown): boolean | null | undefined {
	const text = String(value ?? "")
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
	if (text === "") return null;
	if (YES.has(text)) return true;
	if (NO.has(text)) return false;
	return undefined;
}

/** Non-negative amount; accepts commas and ₹ / Rs. Returns undefined if not a number. */
export function parseAmount(value: unknown): number | null | undefined {
	const text = String(value ?? "")
		.replace(/[₹,\s]/g, "")
		.replace(/^rs\.?/i, "");
	if (text === "") return null;
	const amount = Number(text);
	return Number.isFinite(amount) && amount >= 0 ? amount : undefined;
}

// ── Excel row validation ─────────────────────────────────────────────────────

export type EnrollmentRowValues = {
	ticketNumber: string;
	employeeName: string;
	grade: string | null;
	location: string | null;
	email: string | null;
	mobile: string | null;
	/** null = the cell was blank (leave unchanged on update, NO on create). */
	spouseCovered: boolean | null;
	spouseName: string | null;
	premiumAmount: number | null;
	spousePremiumAmount: number | null;
};

export type EnrollmentRowIssue = { field: string; message: string };

const FIELD_ALIASES: Record<keyof EnrollmentRowValues, string[]> = {
	ticketNumber: [
		"ticketnumber",
		"ticketno",
		"ticket",
		"retireecode",
		"employeecode",
		"empcode",
	],
	employeeName: ["employeename", "name", "fullname", "retireename"],
	grade: ["grade"],
	location: ["location", "plant", "unit"],
	email: ["email", "emailid", "emailaddress", "employeeemail"],
	mobile: [
		"mobile",
		"mobilenumber",
		"mobileno",
		"phone",
		"phonenumber",
		"employeephonenumber",
	],
	spouseCovered: [
		"spousecovered",
		"spousecover",
		"spouseenrolled",
		"spousepremiumpaid",
		"spousecoverage",
	],
	spouseName: ["spousename"],
	premiumAmount: ["premiumamount", "premium", "subscription", "subscriptionamount"],
	spousePremiumAmount: [
		"spousepremiumamount",
		"spousepremium",
		"spousesubscription",
		"spousesubscriptionamount",
	],
};

const compactKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Reads a cell by any of the accepted header spellings. */
function pick(raw: Record<string, string>, field: keyof EnrollmentRowValues): string {
	const wanted = FIELD_ALIASES[field];
	for (const [key, value] of Object.entries(raw)) {
		if (wanted.includes(compactKey(key))) return String(value ?? "").trim();
	}
	return "";
}

/** Which of the required columns the sheet lacks (from its header cells). */
export function missingRequiredColumns(headers: string[]): string[] {
	const present = new Set(headers.map(compactKey));
	const missing: string[] = [];
	if (!FIELD_ALIASES.ticketNumber.some((alias) => present.has(alias)))
		missing.push("ticketNumber");
	if (!FIELD_ALIASES.employeeName.some((alias) => present.has(alias)))
		missing.push("employeeName");
	for (const field of ["grade", "email", "mobile"] as const) {
		if (!FIELD_ALIASES[field].some((alias) => present.has(alias)))
			missing.push(field);
	}
	return missing;
}

const NAME_PATTERN = /^[\p{L}][\p{L} .'-]*$/u;
const TICKET_PATTERN = /^[A-Z0-9-]{2,30}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const GRADE_PATTERN = /^[A-Z0-9][A-Z0-9 -]{0,19}$/;

/**
 * Validates one sheet row. Ticket number, name, grade, email and mobile are
 * mandatory (a retiree can't be initiated without them); every other cell is
 * optional but, if filled, must be well-formed.
 * `warnings` never block the row.
 */
export function validateEnrollmentRow(raw: Record<string, string>): {
	values: EnrollmentRowValues | null;
	errors: EnrollmentRowIssue[];
	warnings: string[];
} {
	const errors: EnrollmentRowIssue[] = [];
	const warnings: string[] = [];

	const ticketNumber = normalizeTicket(pick(raw, "ticketNumber"));
	if (!ticketNumber) {
		errors.push({ field: "ticketNumber", message: "Ticket number is required" });
	} else if (!TICKET_PATTERN.test(ticketNumber)) {
		errors.push({
			field: "ticketNumber",
			message: "Ticket number may only contain letters, numbers and hyphens",
		});
	}

	const employeeName = pick(raw, "employeeName").replace(/\s+/g, " ");
	if (employeeName.length < 2) {
		errors.push({
			field: "employeeName",
			message: "Employee name is required (at least 2 characters)",
		});
	} else if (!NAME_PATTERN.test(employeeName)) {
		errors.push({
			field: "employeeName",
			message: "Name may only contain letters, spaces and . ' -",
		});
	}

	const gradeText = pick(raw, "grade").toUpperCase();
	if (!gradeText) {
		errors.push({ field: "grade", message: "Grade is required" });
	} else if (!GRADE_PATTERN.test(gradeText)) {
		errors.push({
			field: "grade",
			message: "Grade may only contain letters, numbers, spaces and hyphens",
		});
	}

	const emailText = normalizeEmail(pick(raw, "email"));
	let email: string | null = null;
	if (!emailText) {
		errors.push({ field: "email", message: "Email is required" });
	} else if (EMAIL_PATTERN.test(emailText)) {
		email = emailText;
	} else {
		errors.push({ field: "email", message: "Invalid email format" });
	}

	const mobileText = pick(raw, "mobile");
	let mobile: string | null = null;
	if (!mobileText) {
		errors.push({ field: "mobile", message: "Mobile is required" });
	} else {
		mobile = normalizeMobile(mobileText);
		if (!mobile) {
			errors.push({
				field: "mobile",
				message: "Mobile must be a 10-digit Indian number starting with 6-9",
			});
		}
	}

	const spouseCovered = parseYesNo(pick(raw, "spouseCovered"));
	if (spouseCovered === undefined) {
		errors.push({
			field: "spouseCovered",
			message: "Spouse covered must be YES or NO",
		});
	}

	const spouseNameText = pick(raw, "spouseName").replace(/\s+/g, " ");
	let spouseName: string | null = null;
	if (spouseNameText) {
		if (NAME_PATTERN.test(spouseNameText)) spouseName = spouseNameText;
		else
			errors.push({
				field: "spouseName",
				message: "Spouse name may only contain letters, spaces and . ' -",
			});
	}

	const premiumAmount = parseAmount(pick(raw, "premiumAmount"));
	if (premiumAmount === undefined)
		errors.push({ field: "premiumAmount", message: "Premium must be a number" });
	const spousePremiumAmount = parseAmount(pick(raw, "spousePremiumAmount"));
	if (spousePremiumAmount === undefined)
		errors.push({
			field: "spousePremiumAmount",
			message: "Spouse premium must be a number",
		});

	if (spouseCovered === true && !spouseName)
		warnings.push("Spouse is covered but no spouse name was given");
	if (spouseCovered === false && (spousePremiumAmount ?? 0) > 0)
		warnings.push("A spouse premium is listed but spouse covered is NO");

	if (errors.length) return { values: null, errors, warnings };

	return {
		values: {
			ticketNumber,
			employeeName,
			grade: gradeText,
			location: pick(raw, "location") || null,
			email,
			mobile,
			spouseCovered: spouseCovered ?? null,
			spouseName,
			premiumAmount: premiumAmount ?? null,
			spousePremiumAmount: spousePremiumAmount ?? null,
		},
		errors,
		warnings,
	};
}

// ── what a claim may do, given the enrollment ────────────────────────────────

/**
 * SPOUSE / BOTH cover is allowed only when the spouse premium was paid.
 * Applies to a claim linked to an enrollment; claims made before enrollments
 * existed (no enrollmentId) are not affected.
 */
export function assertCoverAllowedByEnrollment(
	claimCover: string | null | undefined,
	spouseCovered: boolean,
): void {
	if (!spouseCovered && (claimCover === "SPOUSE" || claimCover === "BOTH")) {
		throw new ApiError(
			400,
			"Spouse cover is not active for this financial year (spouse premium not paid), so only SELF claims can be made.",
		);
	}
}

/**
 * The person on a spectacles line must be someone the claim covers:
 * SELF cover → Self only, SPOUSE cover → Spouse only, BOTH → either.
 */
export function assertSpectaclePatientsMatchCover(
	bills: Array<{ claimHead: unknown; patient?: unknown }>,
	claimCover: string | null | undefined,
): void {
	if (!claimCover) return;
	for (const bill of bills) {
		if (String(bill.claimHead) !== OPHTHALMIC_CLAIM_HEAD) continue;
		const patient = normalizePatient(bill.patient);
		if (!patient) continue;
		if (claimCover === "SELF" && patient === "SPOUSE")
			throw new ApiError(
				400,
				"Spectacles are marked for the spouse, but this claim covers SELF only.",
			);
		if (claimCover === "SPOUSE" && patient === "SELF")
			throw new ApiError(
				400,
				"Spectacles are marked for self, but this claim covers the SPOUSE only.",
			);
	}
}

// ── list status ──────────────────────────────────────────────────────────────

export type EnrollmentListStatus =
	| "NOT_INITIATED"
	| "AWAITING_RETIREE"
	| "IN_PROGRESS"
	| "COMPLETED"
	/** Started, never submitted, and the year ended. */
	| "EXPIRED";

/** One status per retiree, derived from their claims — never stored. */
export function deriveEnrollmentStatus(claimStatuses: string[]): EnrollmentListStatus {
	if (!claimStatuses.length) return "NOT_INITIATED";
	const live = claimStatuses.filter((status) => status !== "EXPIRED");
	if (!live.length) return "EXPIRED";
	claimStatuses = live;
	if (claimStatuses.includes("AWAITING_EX_EMPLOYEE")) return "AWAITING_RETIREE";
	if (
		claimStatuses.some(
			(status) =>
				status === "IN_PROGRESS" ||
				status === "RECOMMENDED_FOR_PAYMENT" ||
				status === "CLARIFICATION_REQUESTED",
		)
	)
		return "IN_PROGRESS";
	return "COMPLETED";
}

/** What is missing before this retiree can be initiated (empty = ready). */
export function missingForInitiation(row: {
	employeeName?: string | null;
	grade?: string | null;
	email?: string | null;
	mobile?: string | null;
}): string[] {
	const missing: string[] = [];
	if (!row.employeeName) missing.push("name");
	if (!row.grade) missing.push("grade");
	if (!row.email) missing.push("email");
	if (!row.mobile) missing.push("mobile");
	return missing;
}
