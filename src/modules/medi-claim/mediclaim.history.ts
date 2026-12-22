import { prisma } from "@shared/config/prisma";
import type { Prisma } from "../../prisma/generated/prisma/client";
import {
	CLAIM_STATUS,
	SETTLED_CLAIM_STATUSES,
	claimStatusLabel,
} from "./mediclaim.constants";
import { summariseBills } from "./mediclaim.helper";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.history.ts
//
// "Past claims" of a retiree. MD-grade retirees have no limit, so instead of a
// balance the claim form shows only this list (Dec 2026 decision). Other
// grades get it too, under the eligibility panel.
// ─────────────────────────────────────────────────────────────────────────────

export type PastClaim = {
	id: string;
	referenceNumber: string;
	status: string;
	statusLabel: string;
	submittedAt: Date | null;
	created_at: Date;
	totalClaimed: number;
	/** null until the claim is decided (approved / closed). */
	totalApproved: number | null;
	billCount: number;
	approvedBillCount: number;
	rejectedBillCount: number;
};

const PAST_CLAIMS_LIMIT = 20;

/** The retiree's other submitted claims, newest first (never the claim itself). */
export async function loadPastClaims(claim: {
	id?: string | null;
	guestId?: string | null;
	ticketNumber?: string | null;
	enrollmentId?: string | null;
	mobile?: string | null;
}): Promise<PastClaim[]> {
	const owners: Prisma.MedicalClaimWhereInput[] = [];
	if (claim.guestId) owners.push({ guestId: claim.guestId });
	if (claim.ticketNumber) owners.push({ ticketNumber: claim.ticketNumber });
	if (claim.enrollmentId) owners.push({ enrollmentId: claim.enrollmentId });
	if (!owners.length && claim.mobile) owners.push({ mobile: claim.mobile });
	if (!owners.length) return [];

	const rows = await prisma.medicalClaim.findMany({
		where: {
			OR: owners,
			...(claim.id ? { id: { not: claim.id } } : {}),
			status: {
				notIn: [CLAIM_STATUS.AWAITING_EX_EMPLOYEE, CLAIM_STATUS.EXPIRED],
			},
		},
		orderBy: { created_at: "desc" },
		take: PAST_CLAIMS_LIMIT,
		select: {
			id: true,
			referenceNumber: true,
			status: true,
			submittedAt: true,
			created_at: true,
			totalClaimed: true,
			bills: {
				select: { amount: true, approved: true, approvedClaimAmount: true, meta: true },
			},
		},
	});

	return rows.map((row) => {
		const summary = summariseBills(row.bills, SETTLED_CLAIM_STATUSES.includes(row.status));
		return {
			id: row.id,
			referenceNumber: row.referenceNumber,
			status: row.status,
			statusLabel: claimStatusLabel(row.status),
			submittedAt: row.submittedAt,
			created_at: row.created_at,
			totalClaimed: Number(row.totalClaimed ?? 0),
			totalApproved: summary.totalApproved,
			billCount: summary.billCount,
			approvedBillCount: summary.approvedBillCount,
			rejectedBillCount: summary.rejectedBillCount,
		};
	});
}
