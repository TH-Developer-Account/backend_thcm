// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.sublimits.ts
//
// PURE rules for the EG-grade sub-limits — no DB, no Prisma, no Express — so
// they can be unit-tested with plain objects. The DB-facing code that feeds
// them lives in mediclaim.helper.ts.
//
// THE RULES (EG grades only; confirmed with product):
//   • Period            Financial year, Apr–Mar.
//   • Domiciliary       ₹75,000 per family per FY — the existing regular
//                       bucket (GradeEligibility.annualCap). Dental, spectacles
//                       and the health check-up all count INSIDE it, so they
//                       can never lift a family above ₹75,000 in total.
//   • Dental            ₹20,000 per family per FY.
//   • Health check-up   ₹5,000 per family per FY.
//   • Spectacles        ₹3,000 per person, once in two financial years: a
//     (ophthalmic)      claim in FY N blocks that person in FY N and FY N+1;
//                       they can claim again from FY N+2.
//   • Family            Self + spouse (one pool per retiree).
//   • Hospitalisation   Unchanged: its own ₹1.25 lakh bucket (not in here).
//   • Other grades      None of the sub-limits apply, and dental is not
//                       offered to them.
// ─────────────────────────────────────────────────────────────────────────────

export type Patient = "SELF" | "SPOUSE";

export const DENTAL_CLAIM_HEAD = "DENTAL_TREATMENT";
export const HEALTH_CHECKUP_CLAIM_HEAD = "EXECUTIVE_HEALTH_CHECKUP";
export const OPHTHALMIC_CLAIM_HEAD = "OPHTHALMIC_TREATMENT";

export const EG_SUB_LIMITS = {
	/** Per family, per financial year. */
	dental: 20_000,
	/** Per family, per financial year. */
	healthCheckup: 5_000,
	/** Per person, once in two financial years. */
	ophthalmicPerPerson: 3_000,
} as const;

/** After a spectacles claim in FY N, the next one is allowed from FY N+2. */
export const OPHTHALMIC_GAP_FINANCIAL_YEARS = 2;

export const normalizePatient = (value: unknown): Patient | null =>
	value === "SELF" || value === "SPOUSE" ? value : null;

const toNumber = (value: unknown): number => {
	const parsed = Number(value ?? 0);
	return Number.isFinite(parsed) ? parsed : 0;
};
const toPaise = (value: unknown): number => Math.round(toNumber(value) * 100);

const formatInr = (value: number): string =>
	`₹${value.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// ── financial year ──────────────────────────────────────────────────────────

export interface FinancialYearBounds {
	/** 1 April of the FY containing the reference date (inclusive). */
	start: Date;
	/** 1 April of the next FY (exclusive). */
	end: Date;
	/** 1 April of the FY before (inclusive) — the spectacles look-back start. */
	previousStart: Date;
	/** e.g. "FY 2026-27" */
	label: string;
}

/** India Standard Time, fixed +05:30 (no DST). The financial year turns over at IST midnight. */
const IST_OFFSET_MS = 330 * 60 * 1000;

/** 00:00 IST on the 1st of the given month, as a real instant. */
const istMonthStart = (year: number, monthIndex: number): Date =>
	new Date(Date.UTC(year, monthIndex, 1) - IST_OFFSET_MS);

/** Start year of the financial year containing `ref`, judged in IST (2026 = Apr 2026 to Mar 2027). */
export function getFinancialYearStartYear(ref: Date = new Date()): number {
	const ist = new Date(ref.getTime() + IST_OFFSET_MS);
	return ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
}

export function financialYearLabel(startYear: number): string {
	return `FY ${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

export function getFinancialYearBounds(ref: Date = new Date()): FinancialYearBounds {
	const startYear = getFinancialYearStartYear(ref);
	return {
		start: istMonthStart(startYear, 3),
		end: istMonthStart(startYear + 1, 3),
		previousStart: istMonthStart(startYear - (OPHTHALMIC_GAP_FINANCIAL_YEARS - 1), 3),
		label: financialYearLabel(startYear),
	};
}

// ── counted amount ──────────────────────────────────────────────────────────

/**
 * What a bill uses up of a limit.
 *   settled claim (APPROVED / CLOSED) → the approved amount
 *   held claim (in progress / clarification) → the approved amount if the line
 *     is already approved, otherwise the claimed amount (money is reserved)
 */
export function countedBillAmount(
	bill: {
		amount: unknown;
		approved: boolean | null;
		approvedClaimAmount: unknown;
		/** MedicalClaimBill.meta — a line rejected by a reviewer counts 0. */
		meta?: unknown;
	},
	isSettled: boolean,
): number {
	// A rejected line never uses money (see mediclaim.billRules.ts). Checked
	// inline so this file stays free of imports.
	const meta = bill.meta as { decision?: unknown } | null | undefined;
	if (meta && typeof meta === "object" && meta.decision === "REJECTED") return 0;
	if (isSettled) return toNumber(bill.approvedClaimAmount);
	return bill.approved
		? toNumber(bill.approvedClaimAmount ?? bill.amount)
		: toNumber(bill.amount);
}

// ── eligibility shape ───────────────────────────────────────────────────────

export interface SubLimitBucket {
	/** Cap for this head, per family per FY. */
	annualCap: number;
	/** Settled + on hold, this FY (this retiree's OTHER claims). */
	used: number;
	/** annualCap − used, floored at 0. */
	availableAmount: number;
}

export interface OphthalmicSubLimit {
	/** ₹ per person. */
	perPersonCap: number;
	/** People who already have a spectacles claim in this or the previous FY. */
	blockedPatients: Patient[];
}

export interface EgSubLimits {
	dental: SubLimitBucket;
	healthCheckup: SubLimitBucket;
	ophthalmic: OphthalmicSubLimit;
}

const makeBucket = (cap: number, used: number): SubLimitBucket => {
	const capPaise = toPaise(cap);
	const usedPaise = toPaise(used);
	return {
		annualCap: capPaise / 100,
		used: usedPaise / 100,
		availableAmount: Math.max(capPaise - usedPaise, 0) / 100,
	};
};

/**
 * @param usedByHead  settled + held amounts of the retiree's OTHER claims in
 *                    the current FY, keyed by claim head.
 * @param blockedPatients people with a spectacles claim in this/previous FY.
 */
export function buildSubLimits(
	usedByHead: Record<string, number>,
	blockedPatients: Patient[],
): EgSubLimits {
	return {
		dental: makeBucket(EG_SUB_LIMITS.dental, usedByHead[DENTAL_CLAIM_HEAD] ?? 0),
		healthCheckup: makeBucket(
			EG_SUB_LIMITS.healthCheckup,
			usedByHead[HEALTH_CHECKUP_CLAIM_HEAD] ?? 0,
		),
		ophthalmic: {
			perPersonCap: EG_SUB_LIMITS.ophthalmicPerPerson,
			blockedPatients: [...new Set(blockedPatients)],
		},
	};
}

// ── submit / resubmit guard ─────────────────────────────────────────────────

export interface SubLimitBillInput {
	claimHead: unknown;
	amount: unknown;
	patient?: unknown;
}

const PERSON_LABEL: Record<Patient, string> = { SELF: "self", SPOUSE: "spouse" };

/**
 * Checks a submission's bills against the EG sub-limits. Returns the message
 * of the first rule broken, or null. `subLimits` is null for non-EG grades.
 */
export function evaluateSubLimits(
	bills: SubLimitBillInput[],
	grade: string,
	subLimits: EgSubLimits | null,
): string | null {
	let dental = 0;
	let healthCheckup = 0;
	const spectacles: Record<Patient, number> = { SELF: 0, SPOUSE: 0 };

	for (const [index, bill] of bills.entries()) {
		const head = String(bill.claimHead);
		const amount = toPaise(bill.amount);

		if (head === DENTAL_CLAIM_HEAD) dental += amount;
		else if (head === HEALTH_CHECKUP_CLAIM_HEAD) healthCheckup += amount;
		else if (head === OPHTHALMIC_CLAIM_HEAD && subLimits) {
			const patient = normalizePatient(bill.patient);
			if (!patient) {
				return `Bill #${index + 1}: select who the spectacles (ophthalmic) bill is for — self or spouse`;
			}
			spectacles[patient] += amount;
		}
	}

	if (!subLimits) {
		return dental > 0
			? `Dental treatment is covered only for EG grades (grade "${grade}" is not eligible)`
			: null;
	}

	if (dental > toPaise(subLimits.dental.availableAmount)) {
		return `Dental total ${formatInr(dental / 100)} exceeds the ${formatInr(subLimits.dental.availableAmount)} available (limit ${formatInr(subLimits.dental.annualCap)} per family per financial year).`;
	}

	if (healthCheckup > toPaise(subLimits.healthCheckup.availableAmount)) {
		return `Health check-up total ${formatInr(healthCheckup / 100)} exceeds the ${formatInr(subLimits.healthCheckup.availableAmount)} available (limit ${formatInr(subLimits.healthCheckup.annualCap)} per family per financial year).`;
	}

	for (const patient of ["SELF", "SPOUSE"] as const) {
		if (spectacles[patient] <= 0) continue;
		if (subLimits.ophthalmic.blockedPatients.includes(patient)) {
			return `Spectacles for ${PERSON_LABEL[patient]} were already claimed in this or the previous financial year. They can be claimed once in two financial years.`;
		}
		if (spectacles[patient] > toPaise(subLimits.ophthalmic.perPersonCap)) {
			return `Spectacles total ${formatInr(spectacles[patient] / 100)} for ${PERSON_LABEL[patient]} exceeds the ${formatInr(subLimits.ophthalmic.perPersonCap)} limit per person.`;
		}
	}

	return null;
}
