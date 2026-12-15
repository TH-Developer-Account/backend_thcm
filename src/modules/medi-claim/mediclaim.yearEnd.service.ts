import { prisma } from "@shared/config/prisma";
import {
	getFinancialYearBounds,
	getFinancialYearStartYear,
} from "./mediclaim.sublimits";

/** The financial year a claim belongs to: its list's year, else the year it was created in. */
export function claimFinancialYear(claim: {
	enrollment?: { financialYear: number } | null;
	created_at: Date;
}): number {
	return claim.enrollment?.financialYear ?? getFinancialYearStartYear(claim.created_at);
}

/** True when a claim still waiting for the retiree belongs to a year that has ended. */
export function isInitiatedClaimExpired(
	claim: { enrollment?: { financialYear: number } | null; created_at: Date },
	ref: Date = new Date(),
): boolean {
	return claimFinancialYear(claim) < getFinancialYearStartYear(ref);
}

/** Claims that were started, never submitted, and whose financial year has ended. */
export const staleInitiatedWhere = (ref: Date = new Date()) => ({
	status: "AWAITING_EX_EMPLOYEE" as const,
	OR: [
		{ enrollment: { is: { financialYear: { lt: getFinancialYearStartYear(ref) } } } },
		{ enrollmentId: null, created_at: { lt: getFinancialYearBounds(ref).start } },
	],
});

let lastSweepAt = 0;
const SWEEP_EVERY_MS = 5 * 60 * 1000;

/**
 * Safety net: marks stale claims EXPIRED when someone opens a listing or a
 * retiree's link, at most every five minutes per process. The daily job does
 * the same sweep (and tells HR); this only covers the hours before it runs.
 */
export async function expireStaleInitiatedClaims(
	ref: Date = new Date(),
	force = false,
): Promise<number> {
	if (!force && Date.now() - lastSweepAt < SWEEP_EVERY_MS) return 0;
	lastSweepAt = Date.now();
	const result = await prisma.medicalClaim.updateMany({
		where: staleInitiatedWhere(ref),
		data: { status: "EXPIRED" },
	});
	return result.count;
}
