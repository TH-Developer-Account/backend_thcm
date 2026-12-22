import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { checkOtpLimit, updateOtpLimit } from "@auth/otpRateLimiter";
import { OtpService } from "@auth/otp.services";
import type { Prisma } from "../../prisma/generated/prisma/client";
import {
	getCurrentFinancialYear,
	normalizeEmail,
	normalizeMobile,
} from "./mediclaim.enrollment.helper";
import {
	CLAIM_STATUS,
	HOLD_CLAIM_STATUSES,
	MEDICAL_ACTIONS,
} from "./mediclaim.constants";
import {
	assertTmAgeWithin,
	isTmGrade,
	parseDateOfBirth,
} from "./mediclaim.ageLimit";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.profile.ts
//
// Retiree profile (Dec 2026 change set, item 6). Every enrolment initiation
// sends an "Action Required" email; the retiree must complete this profile
// before their claim can be submitted.
//
//   Pre-filled, read-only   employee name, ticket number, email (from the list)
//   Mandatory               mobile (from the list), alternate mobile,
//                           residential address, alternate email
//   Mandatory if the spouse is covered (spouse premium paid)
//                           spouse mobile, spouse email
//
// Where it is stored (no schema change): MedicalInsuranceEnrollment.meta.profile
// for the financial year, or MedicalClaim.meta.profile for an older claim with
// no enrollment. A new year's enrollment starts empty but is pre-filled from
// the retiree's latest earlier profile, so they only confirm it.
//
// Contact changes (decided Dec 2026): after guest credentials exist the
// retiree can change their MOBILE from the guest portal (verified by an OTP to
// the new number). The EMAIL stays fixed: the guest login, the claim links and
// HR notices go to it; only an administrator can change it.
// ─────────────────────────────────────────────────────────────────────────────

type Tx = Prisma.TransactionClient | typeof prisma;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_ADDRESS_LENGTH = 10;
const MAX_ADDRESS_LENGTH = 300;

const otpService = new OtpService();

/** Profile gate on submission. Set MEDICLAIM_REQUIRE_PROFILE=false to switch off. */
export const isProfileRequired = (): boolean =>
	process.env.MEDICLAIM_REQUIRE_PROFILE !== "false";

export interface StoredProfile {
	alternateMobile?: string | null;
	residentialAddress?: string | null;
	alternateEmail?: string | null;
	spouseMobile?: string | null;
	spouseEmail?: string | null;
	/** YYYY-MM-DD. Required for TM grades, optional for others. */
	dateOfBirth?: string | null;
	/** Set by the retiree in the profile (replaces the HR list's spouse flag). */
	spouseCovered?: boolean;
	spouseName?: string | null;
	/** Set when the retiree saves a complete profile (ISO). */
	completedAt?: string | null;
	updatedAt?: string | null;
}

export interface RetireeProfileView {
	employeeName: string | null;
	ticketNumber: string | null;
	/** Fixed after initiation (only an administrator can change it). */
	email: string | null;
	/** Changeable from the guest portal (OTP to the new number). */
	mobile: string | null;
	spouseCovered: boolean;
	spouseName: string | null;
	financialYear: number | null;
	grade: string | null;
	dateOfBirth: string;
	alternateMobile: string;
	residentialAddress: string;
	alternateEmail: string;
	spouseMobile: string;
	spouseEmail: string;
	isComplete: boolean;
	completedAt: string | null;
	/** Labels of the fields still missing (empty when complete). */
	missing: string[];
	/** true when the values come from an earlier year and need confirming. */
	prefilledFromEarlierYear: boolean;
}

export type ProfileInput = {
	alternateMobile?: unknown;
	residentialAddress?: unknown;
	alternateEmail?: unknown;
	spouseMobile?: unknown;
	spouseEmail?: unknown;
	dateOfBirth?: unknown;
	spouseCovered?: unknown;
	spouseName?: unknown;
};

type ProfileHolder = {
	kind: "enrollment" | "claim";
	id: string;
	meta: unknown;
	workspaceId: string;
	employeeName: string | null;
	ticketNumber: string | null;
	email: string | null;
	mobile: string | null;
	spouseCovered: boolean;
	spouseName: string | null;
	financialYear: number | null;
	grade: string | null;
	/** Date the retiree was initiated (age is measured on it); null when unknown. */
	initiatedAt: Date | null;
};

// ── meta helpers ─────────────────────────────────────────────────────────────

const asObject = (raw: unknown): Record<string, unknown> =>
	raw && typeof raw === "object" && !Array.isArray(raw)
		? { ...(raw as Record<string, unknown>) }
		: {};

export function readStoredProfile(meta: unknown): StoredProfile {
	const profile = asObject(asObject(meta).profile);
	const text = (key: string) =>
		typeof profile[key] === "string" ? (profile[key] as string) : null;
	return {
		alternateMobile: text("alternateMobile"),
		residentialAddress: text("residentialAddress"),
		alternateEmail: text("alternateEmail"),
		spouseMobile: text("spouseMobile"),
		spouseEmail: text("spouseEmail"),
		dateOfBirth: text("dateOfBirth"),
		spouseCovered: profile.spouseCovered === true,
		spouseName: text("spouseName"),
		completedAt: text("completedAt"),
		updatedAt: text("updatedAt"),
	};
}

const withProfile = (meta: unknown, profile: StoredProfile) => ({
	...asObject(meta),
	v: 1,
	profile,
});

function missingFields(profile: StoredProfile, holder: ProfileHolder): string[] {
	const missing: string[] = [];
	if (!holder.mobile) missing.push("Mobile number");
	if (!profile.alternateMobile) missing.push("Alternate mobile number");
	if (!profile.residentialAddress) missing.push("Residential address");
	if (!profile.alternateEmail) missing.push("Alternate email address");
	if (isTmGrade(holder.grade) && !profile.dateOfBirth) missing.push("Date of birth");
	if (profile.spouseCovered) {
		if (!profile.spouseName) missing.push("Spouse name");
		if (!profile.spouseMobile) missing.push("Spouse mobile number");
		if (!profile.spouseEmail) missing.push("Spouse email address");
	}
	return missing;
}

/**
 * Validates what the retiree typed. Returns the cleaned profile or throws one
 * 400 whose `errors` map field → message (the form shows them per field).
 */
export function validateProfileInput(
	input: ProfileInput,
	holder: { mobile: string | null; email: string | null; grade: string | null },
): StoredProfile {
	const errors: Record<string, string> = {};

	const alternateMobile = normalizeMobile(input.alternateMobile);
	if (!String(input.alternateMobile ?? "").trim()) {
		errors.alternateMobile = "Alternate mobile number is required.";
	} else if (!alternateMobile) {
		errors.alternateMobile = "Enter a valid 10-digit mobile number starting with 6-9.";
	} else if (holder.mobile && alternateMobile === holder.mobile) {
		errors.alternateMobile = "The alternate mobile must be different from your mobile.";
	}

	const residentialAddress = String(input.residentialAddress ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (!residentialAddress) {
		errors.residentialAddress = "Residential address is required.";
	} else if (residentialAddress.length < MIN_ADDRESS_LENGTH) {
		errors.residentialAddress = `Enter the full address (at least ${MIN_ADDRESS_LENGTH} characters).`;
	} else if (residentialAddress.length > MAX_ADDRESS_LENGTH) {
		errors.residentialAddress = `Address must be at most ${MAX_ADDRESS_LENGTH} characters.`;
	}

	const alternateEmail = normalizeEmail(input.alternateEmail);
	if (!alternateEmail) {
		errors.alternateEmail = "Alternate email address is required.";
	} else if (!EMAIL_PATTERN.test(alternateEmail) || alternateEmail.length > 254) {
		errors.alternateEmail = "Enter a valid email address.";
	} else if (holder.email && alternateEmail === normalizeEmail(holder.email)) {
		errors.alternateEmail = "The alternate email must be different from your email.";
	}

	const spouseCovered =
		input.spouseCovered === true || input.spouseCovered === "true" || input.spouseCovered === "YES";
	const spouseName = String(input.spouseName ?? "").replace(/\s+/g, " ").trim() || null;
	if (spouseCovered && !spouseName) {
		errors.spouseName = "Spouse name is required (your spouse is covered).";
	}
	let spouseMobile: string | null = null;
	let spouseEmail: string | null = null;
	const spouseMobileText = String(input.spouseMobile ?? "").trim();
	const spouseEmailText = normalizeEmail(input.spouseEmail);
	if (spouseCovered || spouseMobileText) {
		spouseMobile = normalizeMobile(spouseMobileText);
		if (!spouseMobileText) {
			errors.spouseMobile = "Spouse mobile number is required (your spouse is covered).";
		} else if (!spouseMobile) {
			errors.spouseMobile = "Enter a valid 10-digit mobile number starting with 6-9.";
		}
	}
	if (spouseCovered || spouseEmailText) {
		if (!spouseEmailText) {
			errors.spouseEmail = "Spouse email address is required (your spouse is covered).";
		} else if (!EMAIL_PATTERN.test(spouseEmailText) || spouseEmailText.length > 254) {
			errors.spouseEmail = "Enter a valid email address.";
		} else {
			spouseEmail = spouseEmailText;
		}
	}

	const dateOfBirthText = String(input.dateOfBirth ?? "").trim();
	const parsedDob = parseDateOfBirth(dateOfBirthText);
	let dateOfBirth: string | null = null;
	if (!dateOfBirthText) {
		if (isTmGrade(holder.grade)) {
			errors.dateOfBirth = "Date of birth is required for TM grade retirees.";
		}
	} else if (!parsedDob) {
		errors.dateOfBirth = "Enter a valid date of birth.";
	} else if (parsedDob.getTime() > Date.now()) {
		errors.dateOfBirth = "Date of birth can't be in the future.";
	} else {
		dateOfBirth = dateOfBirthText;
	}

	if (Object.keys(errors).length) {
		// error.middleware forwards `errors` as [{ path, message }] so the form
		// can show each message under its field.
		const error = new ApiError(400, Object.values(errors)[0]) as ApiError & {
			errors?: { path: string; message: string }[];
		};
		error.errors = Object.entries(errors).map(([path, message]) => ({
			path,
			message,
		}));
		throw error;
	}

	const now = new Date().toISOString();
	return {
		alternateMobile,
		residentialAddress,
		alternateEmail,
		spouseCovered,
		spouseName: spouseCovered ? spouseName : null,
		spouseMobile,
		spouseEmail,
		dateOfBirth,
		completedAt: now,
		updatedAt: now,
	};
}

// ── holders ──────────────────────────────────────────────────────────────────

async function holderForClaim(tx: Tx, claimId: string): Promise<ProfileHolder> {
	const claim = await tx.medicalClaim.findUnique({
		where: { id: claimId },
		select: {
			id: true,
			meta: true,
			workspaceId: true,
			employeeName: true,
			ticketNumber: true,
			email: true,
			mobile: true,
			grade: true,
			created_at: true,
			spouseName: true,
			enrollment: {
				select: {
					id: true,
					meta: true,
					workspaceId: true,
					employeeName: true,
					ticketNumber: true,
					email: true,
					mobile: true,
					spouseCovered: true,
					spouseName: true,
					financialYear: true,
					grade: true,
				},
			},
		},
	});
	if (!claim) throw new ApiError(404, "Medical claim not found");

	if (claim.enrollment) {
		const e = claim.enrollment;
		return {
			kind: "enrollment",
			id: e.id,
			meta: e.meta,
			workspaceId: e.workspaceId,
			employeeName: e.employeeName,
			ticketNumber: e.ticketNumber,
			email: e.email ?? claim.email,
			mobile: e.mobile ?? claim.mobile,
			spouseCovered: readStoredProfile(e.meta).spouseCovered === true,
			spouseName: readStoredProfile(e.meta).spouseName ?? null,
			financialYear: e.financialYear,
			grade: e.grade,
			initiatedAt: await initiationDate(tx, e.id),
		};
	}
	return {
		kind: "claim",
		id: claim.id,
		meta: claim.meta,
		workspaceId: claim.workspaceId,
		employeeName: claim.employeeName,
		ticketNumber: claim.ticketNumber,
		email: claim.email,
		mobile: claim.mobile,
		// No enrolment: the retiree's own profile holds the spouse details.
		spouseCovered: readStoredProfile(claim.meta).spouseCovered === true,
		spouseName: readStoredProfile(claim.meta).spouseName ?? claim.spouseName,
		financialYear: null,
		grade: claim.grade,
		initiatedAt: claim.created_at ?? null,
	};
}

/** Initiation date of a retiree: the first claim made from their enrolment. */
async function initiationDate(tx: Tx, enrollmentId: string): Promise<Date | null> {
	const first = await tx.medicalClaim.findFirst({
		where: { enrollmentId },
		orderBy: { created_at: "asc" },
		select: { created_at: true },
	});
	return first?.created_at ?? null;
}

type GuestIdentity = { id: string; mobile: string | null; email: string | null };

/** The retiree's latest claim (any year) — used for logs and as a fallback holder. */
async function latestGuestClaim(guest: GuestIdentity) {
	return prisma.medicalClaim.findFirst({
		where: {
			OR: [
				{ guestId: guest.id },
				...(guest.mobile ? [{ mobile: guest.mobile }] : []),
			],
		},
		orderBy: { created_at: "desc" },
		select: { id: true, workspaceId: true },
	});
}

async function holderForGuest(guest: GuestIdentity): Promise<ProfileHolder> {
	const year = getCurrentFinancialYear();
	const enrollment = await prisma.medicalInsuranceEnrollment.findFirst({
		where: {
			financialYear: year,
			OR: [
				{ claims: { some: { guestId: guest.id } } },
				...(guest.mobile ? [{ mobile: guest.mobile }] : []),
			],
		},
		orderBy: { createdAt: "desc" },
	});
	if (enrollment) {
		return {
			kind: "enrollment",
			id: enrollment.id,
			meta: enrollment.meta,
			workspaceId: enrollment.workspaceId,
			employeeName: enrollment.employeeName,
			ticketNumber: enrollment.ticketNumber,
			email: enrollment.email ?? guest.email,
			mobile: guest.mobile ?? enrollment.mobile,
			spouseCovered: readStoredProfile(enrollment.meta).spouseCovered === true,
			spouseName: readStoredProfile(enrollment.meta).spouseName ?? null,
			financialYear: enrollment.financialYear,
			grade: enrollment.grade,
			initiatedAt: await initiationDate(prisma, enrollment.id),
		};
	}
	const latest = await latestGuestClaim(guest);
	if (!latest) {
		throw new ApiError(404, "No medical claim was found for your account. Please contact HR.");
	}
	const holder = await holderForClaim(prisma, latest.id);
	return { ...holder, mobile: guest.mobile ?? holder.mobile, email: holder.email ?? guest.email };
}

/** Latest earlier-year profile for this retiree, to pre-fill a new year. */
async function earlierProfile(holder: ProfileHolder): Promise<StoredProfile | null> {
	if (holder.kind !== "enrollment" || !holder.ticketNumber) return null;
	const earlier = await prisma.medicalInsuranceEnrollment.findMany({
		where: {
			workspaceId: holder.workspaceId,
			ticketNumber: holder.ticketNumber,
			id: { not: holder.id },
		},
		orderBy: { financialYear: "desc" },
		select: { meta: true },
		take: 5,
	});
	for (const row of earlier) {
		const profile = readStoredProfile(row.meta);
		if (profile.completedAt) return profile;
	}
	return null;
}

async function toView(holder: ProfileHolder): Promise<RetireeProfileView> {
	const stored = readStoredProfile(holder.meta);
	const isComplete =
		Boolean(stored.completedAt) && missingFields(stored, holder).length === 0;
	const prefill = !stored.completedAt ? await earlierProfile(holder) : null;
	const shown = prefill ?? stored;
	return {
		employeeName: holder.employeeName,
		ticketNumber: holder.ticketNumber,
		email: holder.email,
		mobile: holder.mobile,
		spouseCovered: shown.spouseCovered === true,
		spouseName: shown.spouseName ?? null,
		financialYear: holder.financialYear,
		grade: holder.grade,
		dateOfBirth: shown.dateOfBirth ?? "",
		alternateMobile: shown.alternateMobile ?? "",
		residentialAddress: shown.residentialAddress ?? "",
		alternateEmail: shown.alternateEmail ?? "",
		spouseMobile: shown.spouseMobile ?? "",
		spouseEmail: shown.spouseEmail ?? "",
		isComplete,
		completedAt: isComplete ? (stored.completedAt ?? null) : null,
		missing: isComplete ? [] : missingFields(stored, holder),
		prefilledFromEarlierYear: Boolean(prefill),
	};
}

/** TM grades: age on the initiation date must be within the limit. Runs when the date of birth is saved. */
function assertHolderAge(holder: ProfileHolder, profile: StoredProfile): void {
	const dob = profile.dateOfBirth ? parseDateOfBirth(profile.dateOfBirth) : null;
	if (!dob) return;
	assertTmAgeWithin(holder.grade, dob, holder.initiatedAt ?? new Date());
}

/**
 * Initiation gate for TM grades. A date of birth already on record (this year's
 * profile, or an earlier year's for the same ticket number) is checked on the
 * initiation date. Without one, the check runs when the retiree saves their DOB.
 */
export async function assertInitiationAgeAllowed(enrollment: {
	id: string;
	workspaceId: string;
	ticketNumber: string;
	grade: string | null;
	meta: unknown;
}): Promise<void> {
	if (!isTmGrade(enrollment.grade)) return;
	let dobText = readStoredProfile(enrollment.meta).dateOfBirth ?? null;
	if (!dobText) {
		const earlier = await earlierProfile({
			kind: "enrollment",
			id: enrollment.id,
			meta: enrollment.meta,
			workspaceId: enrollment.workspaceId,
			employeeName: null,
			ticketNumber: enrollment.ticketNumber,
			email: null,
			mobile: null,
			spouseCovered: false,
			spouseName: null,
			financialYear: null,
			grade: enrollment.grade,
			initiatedAt: null,
		});
		dobText = earlier?.dateOfBirth ?? null;
	}
	const dob = dobText ? parseDateOfBirth(dobText) : null;
	if (dob) assertTmAgeWithin(enrollment.grade, dob, new Date());
}

async function writeProfile(
	tx: Tx,
	holder: ProfileHolder,
	profile: StoredProfile,
): Promise<void> {
	if (holder.kind === "enrollment") {
		await tx.medicalInsuranceEnrollment.update({
			where: { id: holder.id },
			data: { meta: withProfile(holder.meta, profile) as unknown as Prisma.InputJsonValue },
		});
	} else {
		await tx.medicalClaim.update({
			where: { id: holder.id },
			data: { meta: withProfile(holder.meta, profile) as unknown as Prisma.InputJsonValue },
		});
	}
}

// ── public API ───────────────────────────────────────────────────────────────

/** Profile for the claim behind an emailed link (and for staff viewing a claim). */
export async function getProfileForClaim(claimId: string): Promise<RetireeProfileView> {
	return toView(await holderForClaim(prisma, claimId));
}

/** Retiree saves the profile from the emailed link (before the first submit). */
export async function saveProfileForClaim(
	claimId: string,
	input: ProfileInput,
	actorGuestId: string | null = null,
): Promise<RetireeProfileView> {
	const holder = await holderForClaim(prisma, claimId);
	if (!holder.mobile) {
		throw new ApiError(
			400,
			"Your mobile number is missing from HR's records. Please contact HR to add it.",
		);
	}
	const profile = validateProfileInput(input, holder);
	assertHolderAge(holder, profile);
	await prisma.$transaction(async (tx) => {
		await writeProfile(tx, holder, profile);
		await tx.activityLog.create({
			data: {
				subjectType: "MEDICAL_CLAIM",
				subjectId: claimId,
				actorId: null,
				actorGuestId,
				action: MEDICAL_ACTIONS.PROFILE_COMPLETED,
				metadata: { reason: "Retiree completed their profile." },
			},
		});
	});
	return toView({ ...holder, meta: withProfile(holder.meta, profile) });
}

/** Submit gate: true when no profile is required or it is complete. */
export async function isProfileCompleteForClaim(claimId: string): Promise<boolean> {
	if (!isProfileRequired()) return true;
	return (await getProfileForClaim(claimId)).isComplete;
}

export async function assertProfileCompleteForClaim(claimId: string): Promise<void> {
	if (!(await isProfileCompleteForClaim(claimId))) {
		throw new ApiError(
			400,
			"Please complete your profile (alternate mobile, residential address and alternate email) before submitting the claim.",
		);
	}
}

/** Guest portal: the logged-in retiree's profile. */
export async function getProfileForGuest(guest: GuestIdentity): Promise<RetireeProfileView> {
	return toView(await holderForGuest(guest));
}

export async function assertProfileCompleteForGuest(guest: GuestIdentity): Promise<void> {
	if (!isProfileRequired()) return;
	const view = await getProfileForGuest(guest);
	if (!view.isComplete) {
		throw new ApiError(
			400,
			"Please complete your profile under My Profile before starting a new claim.",
		);
	}
}

export async function saveProfileForGuest(
	guest: GuestIdentity,
	input: ProfileInput,
): Promise<RetireeProfileView> {
	const holder = await holderForGuest(guest);
	const profile = validateProfileInput(input, holder);
	assertHolderAge(holder, profile);
	const latest = await latestGuestClaim(guest);
	await prisma.$transaction(async (tx) => {
		await writeProfile(tx, holder, profile);
		if (latest) {
			await tx.activityLog.create({
				data: {
					subjectType: "MEDICAL_CLAIM",
					subjectId: latest.id,
					actorGuestId: guest.id,
					action: MEDICAL_ACTIONS.PROFILE_COMPLETED,
					metadata: { reason: "Retiree updated their profile from the guest portal." },
				},
			});
		}
	});
	return toView({ ...holder, meta: withProfile(holder.meta, profile) });
}

// ── mobile change (guest portal, OTP to the new number) ─────────────────────

async function assertMobileAvailable(
	guest: GuestIdentity,
	mobile: string,
	holder: ProfileHolder,
): Promise<void> {
	if (guest.mobile && mobile === guest.mobile) {
		throw new ApiError(400, "This is already your mobile number.");
	}
	const taken = await prisma.guest.findUnique({ where: { mobile }, select: { id: true } });
	if (taken && taken.id !== guest.id) {
		throw new ApiError(409, "This mobile number is already used by another account.");
	}
	if (holder.kind === "enrollment" && holder.financialYear !== null) {
		const clash = await prisma.medicalInsuranceEnrollment.findFirst({
			where: {
				workspaceId: holder.workspaceId,
				financialYear: holder.financialYear,
				mobile,
				id: { not: holder.id },
			},
			select: { id: true },
		});
		if (clash) {
			throw new ApiError(
				409,
				"This mobile number belongs to another retiree on this year's list. Please contact HR.",
			);
		}
	}
}

/** Step 1: send an OTP to the NEW number. */
export async function sendMobileChangeOtp(
	guest: GuestIdentity,
	rawMobile: unknown,
): Promise<void> {
	const mobile = normalizeMobile(rawMobile);
	if (!mobile) {
		throw new ApiError(400, "Enter a valid 10-digit mobile number starting with 6-9.");
	}
	await assertMobileAvailable(guest, mobile, await holderForGuest(guest));

	const limit = await checkOtpLimit(mobile);
	if (!limit.allowed) throw new ApiError(429, limit.message || "Too many OTP requests");
	const result = await otpService.sendOtp(mobile);
	if (result?.type === "error") {
		throw new ApiError(502, result.message || "Couldn't send the OTP. Please try again.");
	}
	await updateOtpLimit(mobile);
}

/**
 * Step 2: verify the OTP and move the retiree to the new number: the guest
 * login, this year's enrollment and their claims still in progress.
 */
export async function changeGuestMobile(
	guest: GuestIdentity,
	rawMobile: unknown,
	otp: unknown,
): Promise<RetireeProfileView> {
	const mobile = normalizeMobile(rawMobile);
	if (!mobile) {
		throw new ApiError(400, "Enter a valid 10-digit mobile number starting with 6-9.");
	}
	const code = String(otp ?? "").trim();
	if (!/^\d{4,8}$/.test(code)) throw new ApiError(400, "Enter the OTP sent to the new number.");

	const holder = await holderForGuest(guest);
	await assertMobileAvailable(guest, mobile, holder);

	const verified = await otpService.verifyOtp(mobile, code);
	if (verified?.type !== "success") {
		throw new ApiError(400, verified?.message || "Invalid or expired OTP");
	}

	const latest = await latestGuestClaim(guest);
	const previous = guest.mobile;
	await prisma.$transaction(async (tx) => {
		await tx.guest.update({ where: { id: guest.id }, data: { mobile } });
		if (holder.kind === "enrollment") {
			await tx.medicalInsuranceEnrollment.update({
				where: { id: holder.id },
				data: { mobile },
			});
		}
		await tx.medicalClaim.updateMany({
			where: {
				guestId: guest.id,
				status: { in: [CLAIM_STATUS.AWAITING_EX_EMPLOYEE, ...HOLD_CLAIM_STATUSES] },
			},
			data: { mobile },
		});
		if (latest) {
			await tx.activityLog.create({
				data: {
					subjectType: "MEDICAL_CLAIM",
					subjectId: latest.id,
					actorGuestId: guest.id,
					action: MEDICAL_ACTIONS.PROFILE_MOBILE_CHANGED,
					metadata: {
						reason: `Retiree changed their mobile from ${previous ?? "—"} to ${mobile} (verified by OTP).`,
					},
				},
			});
		}
	});

	return toView({ ...holder, mobile });
}
