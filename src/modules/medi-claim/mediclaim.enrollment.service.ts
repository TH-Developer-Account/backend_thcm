import { Prisma } from "../../prisma/generated/prisma/client";
import { assertInitiationAgeAllowed } from "./mediclaim.profile";
import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { sendWorkflowMail } from "@mail/workFlowEmail.services";
import { issueAccessToken } from "@shared/services/accessToken.services";
import type { RawRow } from "@import-export/utils/fileParser";
import {
	computeMedicalClaimEligibility,
	eligibilityColumns,
	generateMedicalClaimReferenceNumber,
	getLegacyMediclaimRecord,
	HOSPITALISATION_ANNUAL_CAP,
	HOSPITALISATION_CLAIM_HEAD,
	isHospitalisationGrade,
	resolveGradeForTicketNumber,
} from "./mediclaim.helper";
import { countedBillAmount } from "./mediclaim.sublimits";
import {
	deriveEnrollmentStatus,
	getCurrentFinancialYear,
	MAX_ENROLLMENT_ROWS,
	missingForInitiation,
	normalizeEmail,
	normalizeMobile,
	normalizeTicket,
	validateEnrollmentRow,
	type EnrollmentListStatus,
	type EnrollmentRowValues,
} from "./mediclaim.enrollment.helper";
import { APP_KEY } from "./mediclaim.routes";
import {
	HOLD_CLAIM_STATUSES,
	SETTLED_CLAIM_STATUSES,
	isUnlimitedGrade,
} from "./mediclaim.constants";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.enrollment.service.ts
//
// The yearly retiree list: HR/admin uploads an Excel once a year, rows are
// saved here, and claims are initiated from the list — one at a time or all
// at once. This replaces typing retiree details into the initiation form.
//
// Uniqueness (per workspace + financial year):
//   ticketNumber — one row per retiree (re-upload updates it)
//   mobile       — one retiree per mobile (the Guest login key)
//   email        — NOT unique within the list
//
// Email and mobile can be corrected freely until a claim is started for the
// retiree. After that they are locked: the retiree's guest login and claim
// link depend on them. An administrator can still change them, with a reason
// (changeEnrollmentContact below).
// ─────────────────────────────────────────────────────────────────────────────

type Tx = Prisma.TransactionClient;

const SETTLED = [...SETTLED_CLAIM_STATUSES];
// Includes RECOMMENDED_FOR_PAYMENT (approved by the Approver, waiting on TCS).
const HELD = [...HOLD_CLAIM_STATUSES];
const OPEN_FOR_LINK = "AWAITING_EX_EMPLOYEE";

const LOCKED_CONTACT_MESSAGE =
	"Email and mobile can't be changed once a claim has been started for this retiree. Ask an administrator if it must be corrected.";

/** A claim has been started for this retiree (the contact details are now locked). */
const hasStartedClaims = async (tx: Tx, enrollmentId: string): Promise<boolean> =>
	(await tx.medicalClaim.count({ where: { enrollmentId } })) > 0;

const isUniqueViolation = (error: unknown): boolean =>
	(error as { code?: string } | null)?.code === "P2002";

const round2 = (value: number) => Math.round(value * 100) / 100;

// ── save one row (shared by Excel import and "Add retiree") ──────────────────

export type SaveEnrollmentResult = {
	id: string;
	status: "created" | "updated";
	warnings: string[];
};

export async function saveEnrollmentRow(params: {
	workspaceId: string;
	financialYear: number;
	userId: string;
	values: EnrollmentRowValues;
	importLogId?: string | null;
	/** "create" fails if the ticket is already on this year's list. */
	mode: "upsert" | "create";
}): Promise<SaveEnrollmentResult> {
	const { workspaceId, financialYear, userId, values, importLogId, mode } = params;

	try {
		return await prisma.$transaction(async (tx) => {
			const existing = await tx.medicalInsuranceEnrollment.findUnique({
				where: {
					workspaceId_financialYear_ticketNumber: {
						workspaceId,
						financialYear,
						ticketNumber: values.ticketNumber,
					},
				},
			});

			if (existing && mode === "create") {
				throw new ApiError(
					409,
					`${values.ticketNumber} is already on this year's list.`,
				);
			}

			// Mobile: unique within the year, and fixed once set.
			if (values.mobile) {
				const holder = await tx.medicalInsuranceEnrollment.findFirst({
					where: {
						workspaceId,
						financialYear,
						mobile: values.mobile,
						NOT: { ticketNumber: values.ticketNumber },
					},
					select: { ticketNumber: true, employeeName: true },
				});
				if (holder) {
					throw new ApiError(
						409,
						`Mobile ${values.mobile} already belongs to ${holder.ticketNumber} (${holder.employeeName}) on this list.`,
					);
				}
			}

			// Locked once a claim has been started (an administrator can still
			// change them from the list).
			if (
				existing &&
				((values.mobile && existing.mobile && values.mobile !== existing.mobile) ||
					(values.email && existing.email && values.email !== existing.email)) &&
				(await hasStartedClaims(tx, existing.id))
			) {
				throw new ApiError(409, LOCKED_CONTACT_MESSAGE);
			}

			// Soft checks — reported, never blocking.
			const warnings: string[] = [];
			if (values.email) {
				const sameEmail = await tx.medicalInsuranceEnrollment.findFirst({
					where: {
						workspaceId,
						financialYear,
						email: values.email,
						NOT: { ticketNumber: values.ticketNumber },
					},
					select: { ticketNumber: true },
				});
				if (sameEmail)
					warnings.push(`Email is also used by ${sameEmail.ticketNumber}`);
			}
			const previous = await tx.medicalInsuranceEnrollment.findUnique({
				where: {
					workspaceId_financialYear_ticketNumber: {
						workspaceId,
						financialYear: financialYear - 1,
						ticketNumber: values.ticketNumber,
					},
				},
				select: { mobile: true, grade: true },
			});
			if (previous?.mobile && values.mobile && previous.mobile !== values.mobile)
				warnings.push(`Mobile differs from last year (${previous.mobile})`);
			if (previous?.grade && values.grade && previous.grade !== values.grade)
				warnings.push(`Grade differs from last year (${previous.grade})`);

			const shared = {
				employeeName: values.employeeName,
				...(values.grade !== null && { grade: values.grade }),
				...(values.location !== null && { location: values.location }),
				...(values.email !== null && { email: values.email }),
				...(values.mobile !== null && { mobile: values.mobile }),
				// Spouse cover and name now come from the retiree's profile (paused here):
				// ...(values.spouseCovered !== null && { spouseCovered: values.spouseCovered }),
				// ...(values.spouseName !== null && { spouseName: values.spouseName }),
				...(values.premiumAmount !== null && {
					premiumAmount: values.premiumAmount,
				}),
				// ...(values.spousePremiumAmount !== null && { spousePremiumAmount: values.spousePremiumAmount }),
				...(importLogId ? { importLogId } : {}),
			};

			if (!existing) {
				const created = await tx.medicalInsuranceEnrollment.create({
					data: {
						workspaceId,
						financialYear,
						ticketNumber: values.ticketNumber,
						createdById: userId,
						...shared,
					},
					select: { id: true },
				});
				return { id: created.id, status: "created" as const, warnings };
			}

			await tx.medicalInsuranceEnrollment.update({
				where: { id: existing.id },
				data: shared,
			});

			return { id: existing.id, status: "updated" as const, warnings };
		});
	} catch (error) {
		if (isUniqueViolation(error)) {
			throw new ApiError(
				409,
				"This ticket number or mobile is already on this year's list.",
			);
		}
		throw error;
	}
}

// ── Excel import ─────────────────────────────────────────────────────────────

export type EnrollmentImportRowResult = {
	row: number; // sheet row, header = 1
	ticketNumber: string;
	status: "created" | "updated" | "rejected";
	errors: Array<{ field: string; message: string }>;
	warnings: string[];
};

export type EnrollmentImportResult = {
	financialYear: number;
	totalRows: number;
	created: number;
	updated: number;
	rejected: number;
	results: EnrollmentImportRowResult[];
};

export function assertImportableFinancialYear(financialYear: number): void {
	const current = getCurrentFinancialYear();
	if (
		!Number.isInteger(financialYear) ||
		financialYear < current - 1 ||
		financialYear > current + 1
	) {
		throw new ApiError(
			400,
			`Financial year must be ${current - 1}, ${current} or ${current + 1} (start year, e.g. ${current} = Apr ${current} to Mar ${current + 1}).`,
		);
	}
}

export async function importEnrollmentRows(params: {
	workspaceId: string;
	userId: string;
	financialYear: number;
	rows: RawRow[];
	importLogId?: string | null;
}): Promise<EnrollmentImportResult> {
	const { workspaceId, userId, financialYear, rows, importLogId } = params;
	assertImportableFinancialYear(financialYear);
	if (rows.length > MAX_ENROLLMENT_ROWS) {
		throw new ApiError(
			400,
			`The file has ${rows.length} rows. Upload at most ${MAX_ENROLLMENT_ROWS} rows at a time.`,
		);
	}

	const results: EnrollmentImportRowResult[] = [];
	const seenTicket = new Map<string, number>();
	const seenMobile = new Map<string, number>();

	for (let index = 0; index < rows.length; index++) {
		const rowNumber = index + 2; // header is row 1
		const { values, errors, warnings } = validateEnrollmentRow(rows[index]);
		const ticket = values?.ticketNumber ?? normalizeTicket(rows[index]["ticketnumber"]);

		if (!values) {
			results.push({
				row: rowNumber,
				ticketNumber: ticket,
				status: "rejected",
				errors,
				warnings,
			});
			continue;
		}

		// Duplicates inside the same file: the first row wins.
		const dupTicket = seenTicket.get(values.ticketNumber);
		const dupMobile = values.mobile ? seenMobile.get(values.mobile) : undefined;
		if (dupTicket || dupMobile) {
			const fileErrors: Array<{ field: string; message: string }> = [];
			if (dupTicket)
				fileErrors.push({
					field: "ticketNumber",
					message: `Duplicate of row ${dupTicket}.`,
				});
			if (dupMobile)
				fileErrors.push({
					field: "mobile",
					message: `Same mobile as row ${dupMobile}.`,
				});
			results.push({
				row: rowNumber,
				ticketNumber: values.ticketNumber,
				status: "rejected",
				errors: fileErrors,
				warnings,
			});
			continue;
		}
		seenTicket.set(values.ticketNumber, rowNumber);
		if (values.mobile) seenMobile.set(values.mobile, rowNumber);

		try {
			const saved = await saveEnrollmentRow({
				workspaceId,
				financialYear,
				userId,
				values,
				importLogId,
				mode: "upsert",
			});
			results.push({
				row: rowNumber,
				ticketNumber: values.ticketNumber,
				status: saved.status,
				errors: [],
				warnings: [...warnings, ...saved.warnings],
			});
		} catch (error) {
			results.push({
				row: rowNumber,
				ticketNumber: values.ticketNumber,
				status: "rejected",
				errors: [
					{
						field: "row",
						message:
							error instanceof Error ? error.message : "Could not save this row",
					},
				],
				warnings,
			});
		}
	}

	return {
		financialYear,
		totalRows: rows.length,
		created: results.filter((r) => r.status === "created").length,
		updated: results.filter((r) => r.status === "updated").length,
		rejected: results.filter((r) => r.status === "rejected").length,
		results,
	};
}

// ── edit one row ─────────────────────────────────────────────────────────────

export type EnrollmentPatch = Partial<{
	employeeName: string;
	grade: string | null;
	location: string | null;
	email: string | null;
	mobile: string | null;
	spouseCovered: boolean;
	spouseName: string | null;
	premiumAmount: number | null;
	spousePremiumAmount: number | null;
}>;

export async function updateEnrollment(
	id: string,
	workspaceId: string,
	patch: EnrollmentPatch,
) {
	return prisma.$transaction(async (tx) => {
		const existing = await tx.medicalInsuranceEnrollment.findFirst({
			where: { id, workspaceId },
		});
		if (!existing) throw new ApiError(404, "Enrollment not found");

		const data: Prisma.MedicalInsuranceEnrollmentUpdateInput = {};

		if (patch.employeeName !== undefined) {
			const name = patch.employeeName.trim().replace(/\s+/g, " ");
			if (name.length < 2) throw new ApiError(400, "Name must be at least 2 characters");
			data.employeeName = name;
		}
		if (patch.grade !== undefined) data.grade = patch.grade?.trim().toUpperCase() || null;
		if (patch.location !== undefined) data.location = patch.location?.trim() || null;
		// Spouse cover, name and premium moved to the retiree profile (paused here):
		// if (patch.spouseCovered !== undefined) data.spouseCovered = patch.spouseCovered;
		// if (patch.spouseName !== undefined) data.spouseName = patch.spouseName?.trim() || null;
		if (patch.premiumAmount !== undefined) data.premiumAmount = patch.premiumAmount;
		// if (patch.spousePremiumAmount !== undefined) data.spousePremiumAmount = patch.spousePremiumAmount;

		if (patch.grade !== undefined && !data.grade)
			throw new ApiError(400, "Grade is required");

		let newEmail: string | null | undefined;
		if (patch.email !== undefined) {
			newEmail = patch.email ? normalizeEmail(patch.email) : null;
			if (!newEmail) throw new ApiError(400, "Email is required");
			if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail))
				throw new ApiError(400, "Invalid email format");
			if (newEmail !== existing.email) {
				if (await hasStartedClaims(tx, id))
					throw new ApiError(409, LOCKED_CONTACT_MESSAGE);
				data.email = newEmail;
			}
		}

		if (patch.mobile !== undefined && patch.mobile !== existing.mobile) {
			const mobile = patch.mobile ? normalizeMobile(patch.mobile) : null;
			if (!mobile)
				throw new ApiError(
					400,
					patch.mobile
						? "Mobile must be a 10-digit Indian number starting with 6-9"
						: "Mobile is required",
				);
			if (mobile !== existing.mobile) {
				if (await hasStartedClaims(tx, id))
					throw new ApiError(409, LOCKED_CONTACT_MESSAGE);
			}
			if (mobile) {
				const holder = await tx.medicalInsuranceEnrollment.findFirst({
					where: {
						workspaceId,
						financialYear: existing.financialYear,
						mobile,
						NOT: { id },
					},
					select: { ticketNumber: true },
				});
				if (holder)
					throw new ApiError(409, `Mobile ${mobile} already belongs to ${holder.ticketNumber}.`);
			}
			data.mobile = mobile;
		}

		try {
			return await tx.medicalInsuranceEnrollment.update({
				where: { id },
				data,
			});
		} catch (error) {
			if (isUniqueViolation(error))
				throw new ApiError(409, "That mobile is already on this year's list.");
			throw error;
		}
	});
}

// ── administrator: correct a locked email / mobile ───────────────────────────

/**
 * The exception to the lock: an administrator corrects a retiree's email and/or
 * mobile after a claim was started. It keeps everything that depends on them in
 * step: the retiree's guest login (mobile + email), every claim of this retiree
 * on the list, and the audit trail. A claim still waiting for the retiree is
 * emailed again by "Re-send link" afterwards.
 */
export async function changeEnrollmentContact(params: {
	id: string;
	workspaceId: string;
	userId: string;
	email?: string | null;
	mobile?: string | null;
	reason: string;
}) {
	const { id, workspaceId, userId } = params;
	const reason = params.reason.trim();
	if (reason.length < 3) throw new ApiError(400, "Please give a reason (at least 3 characters)");

	return prisma.$transaction(async (tx) => {
		const existing = await tx.medicalInsuranceEnrollment.findFirst({
			where: { id, workspaceId },
		});
		if (!existing) throw new ApiError(404, "Enrollment not found");

		const email = params.email ? normalizeEmail(params.email) : existing.email;
		if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
			throw new ApiError(400, "Enter a valid email");
		const mobile = params.mobile ? normalizeMobile(params.mobile) : existing.mobile;
		if (!mobile)
			throw new ApiError(400, "Mobile must be a 10-digit Indian number starting with 6-9");

		if (email === existing.email && mobile === existing.mobile)
			throw new ApiError(400, "Nothing to change");

		if (mobile !== existing.mobile) {
			const holder = await tx.medicalInsuranceEnrollment.findFirst({
				where: {
					workspaceId,
					financialYear: existing.financialYear,
					mobile,
					NOT: { id },
				},
				select: { ticketNumber: true },
			});
			if (holder)
				throw new ApiError(409, `Mobile ${mobile} already belongs to ${holder.ticketNumber}.`);
		}

		// The retiree's guest login follows the change.
		const claims = await tx.medicalClaim.findMany({
			where: { enrollmentId: id },
			orderBy: { created_at: "desc" },
			select: { id: true, guestId: true },
		});
		const guestId = claims.find((claim) => claim.guestId)?.guestId ?? null;
		if (guestId) {
			if (mobile !== existing.mobile) {
				const other = await tx.guest.findFirst({
					where: { mobile, NOT: { id: guestId } },
					select: { id: true },
				});
				if (other)
					throw new ApiError(409, `Mobile ${mobile} is already used by another login.`);
			}
			if (email !== existing.email) {
				const other = await tx.guest.findFirst({
					where: { email, NOT: { id: guestId } },
					select: { id: true },
				});
				if (other)
					throw new ApiError(409, `Email ${email} is already used by another login.`);
			}
			await tx.guest.update({ where: { id: guestId }, data: { mobile, email } });
		}

		const updated = await tx.medicalInsuranceEnrollment.update({
			where: { id },
			data: { email, mobile },
		});
		await tx.medicalClaim.updateMany({
			where: { enrollmentId: id },
			data: { email, mobile },
		});

		if (claims[0]) {
			await tx.activityLog.create({
				data: {
					subjectType: APP_KEY as never,
					subjectId: claims[0].id,
					actorId: userId,
					action: "MEDICAL_RETIREE_CONTACT_CHANGED",
					metadata: {
						reason,
						from: { email: existing.email, mobile: existing.mobile },
						to: { email, mobile },
					},
				},
			});
		}
		return updated;
	});
}

// ── listing ──────────────────────────────────────────────────────────────────

export type EnrollmentListTab =
	| "all"
	| "not_initiated"
	| "awaiting"
	| "in_progress"
	| "needs_fixing";

function tabWhere(tab: EnrollmentListTab): Prisma.MedicalInsuranceEnrollmentWhereInput {
	switch (tab) {
		case "not_initiated":
			return { claims: { none: {} } };
		case "awaiting":
			return { claims: { some: { status: OPEN_FOR_LINK } } };
		case "in_progress":
			return { claims: { some: { status: { in: HELD } } } };
		case "needs_fixing":
			return { OR: [{ email: null }, { mobile: null }] };
		default:
			return {};
	}
}

export type RemainingAmounts = {
	grade: string;
	/** MD (and other unlimited grades): no limit; the numbers are not shown. */
	unlimited?: boolean;
	annualCap: number;
	used: number;
	held: number;
	remaining: number;
	hospitalisation: { annualCap: number; used: number; held: number; remaining: number } | null;
} | null;

/**
 * Limit, used, held and remaining per retiree, worked out in one pass for a
 * page of the list. Same rules as the claim form (settled = approved amounts
 * on APPROVED/CLOSED claims, held = IN_PROGRESS/CLARIFICATION claims, legacy
 * balance only while the retiree has nothing settled yet).
 */
async function remainingForEnrollments(
	rows: Array<{ id: string; ticketNumber: string; grade: string | null }>,
): Promise<Map<string, RemainingAmounts>> {
	const out = new Map<string, RemainingAmounts>();
	if (!rows.length) return out;

	const masterGrades = new Map<string, string>();
	const users = await prisma.user.findMany({
		where: { employeeCode: { in: rows.map((row) => row.ticketNumber) } },
		select: { employeeCode: true, grade: true },
	});
	for (const user of users) {
		if (user.employeeCode && user.grade) masterGrades.set(user.employeeCode, user.grade);
	}
	const gradeOf = (row: { ticketNumber: string; grade: string | null }) =>
		masterGrades.get(row.ticketNumber) ??
		getLegacyMediclaimRecord(row.ticketNumber)?.grade ??
		row.grade;

	const grades = [...new Set(rows.map(gradeOf).filter((g): g is string => !!g))];
	const caps = await prisma.gradeEligibility.findMany({
		where: { grade: { in: grades } },
		select: { grade: true, annualCap: true },
	});
	const capByGrade = new Map(caps.map((c) => [c.grade, c.annualCap]));

	const bills = await prisma.medicalClaimBill.findMany({
		where: {
			claim: {
				enrollmentId: { in: rows.map((row) => row.id) },
				status: { in: [...SETTLED, ...HELD] },
			},
		},
		select: {
			claimHead: true,
			amount: true,
			approved: true,
			approvedClaimAmount: true,
			meta: true,
			claim: { select: { enrollmentId: true, status: true } },
		},
	});

	type Totals = { sStd: number; hStd: number; sHosp: number; hHosp: number };
	const totals = new Map<string, Totals>();
	for (const bill of bills) {
		const key = bill.claim.enrollmentId as string;
		const t = totals.get(key) ?? { sStd: 0, hStd: 0, sHosp: 0, hHosp: 0 };
		const settled = SETTLED.includes(String(bill.claim.status));
		const amount = countedBillAmount(bill, settled);
		const hosp = String(bill.claimHead) === HOSPITALISATION_CLAIM_HEAD;
		if (settled) {
			if (hosp) t.sHosp += amount;
			else t.sStd += amount;
		} else if (hosp) t.hHosp += amount;
		else t.hStd += amount;
		totals.set(key, t);
	}

	for (const row of rows) {
		const grade = gradeOf(row);
		if (grade && isUnlimitedGrade(grade)) {
			const t = totals.get(row.id) ?? { sStd: 0, hStd: 0, sHosp: 0, hHosp: 0 };
			out.set(row.id, {
				grade,
				unlimited: true,
				annualCap: 0,
				used: round2(t.sStd + t.sHosp),
				held: round2(t.hStd + t.hHosp),
				remaining: 0,
				hospitalisation: null,
			});
			continue;
		}
		const cap = grade ? capByGrade.get(grade) : null;
		if (!grade || cap === null || cap === undefined) {
			out.set(row.id, null);
			continue;
		}
		const t = totals.get(row.id) ?? { sStd: 0, hStd: 0, sHosp: 0, hHosp: 0 };
		let used = t.sStd;
		if (used === 0) used = getLegacyMediclaimRecord(row.ticketNumber)?.utilizedAmount ?? 0;
		const annualCap = Number(cap);
		out.set(row.id, {
			grade,
			annualCap,
			used: round2(used),
			held: round2(t.hStd),
			remaining: round2(Math.max(annualCap - used - t.hStd, 0)),
			hospitalisation: isHospitalisationGrade(grade)
				? {
						annualCap: HOSPITALISATION_ANNUAL_CAP,
						used: round2(t.sHosp),
						held: round2(t.hHosp),
						remaining: round2(
							Math.max(HOSPITALISATION_ANNUAL_CAP - t.sHosp - t.hHosp, 0),
						),
					}
				: null,
		});
	}
	return out;
}

export async function listEnrollments(params: {
	workspaceId: string;
	financialYear: number;
	tab: EnrollmentListTab;
	search: string;
	pageIndex: number;
	pageSize: number;
}) {
	const { workspaceId, financialYear, tab, search, pageIndex, pageSize } = params;
	const base: Prisma.MedicalInsuranceEnrollmentWhereInput = { workspaceId, financialYear };
	const text = search.trim();
	const where: Prisma.MedicalInsuranceEnrollmentWhereInput = {
		AND: [
			base,
			tabWhere(tab),
			text
				? {
						OR: [
							{ ticketNumber: { contains: text, mode: "insensitive" } },
							{ employeeName: { contains: text, mode: "insensitive" } },
							{ email: { contains: text, mode: "insensitive" } },
							{ mobile: { contains: text } },
						],
					}
				: {},
		],
	};

	const [items, total, all, notInitiated, awaiting, inProgress, needsFixing] =
		await Promise.all([
			prisma.medicalInsuranceEnrollment.findMany({
				where,
				orderBy: [{ employeeName: "asc" }, { ticketNumber: "asc" }],
				skip: pageIndex * pageSize,
				take: pageSize,
				include: {
					claims: {
						select: {
							id: true,
							status: true,
							referenceNumber: true,
							created_at: true,
						},
						orderBy: { created_at: "desc" },
					},
				},
			}),
			prisma.medicalInsuranceEnrollment.count({ where }),
			...(["all", "not_initiated", "awaiting", "in_progress", "needs_fixing"] as const).map(
				(t) =>
					prisma.medicalInsuranceEnrollment.count({
						where: { AND: [base, tabWhere(t)] },
					}),
			),
		]);

	const remaining = await remainingForEnrollments(items);

	return {
		data: items.map((item) => {
			const { claims, ...rest } = item;
			const status: EnrollmentListStatus = deriveEnrollmentStatus(
				claims.map((claim) => claim.status),
			);
			const missing = missingForInitiation(rest);
			return {
				...rest,
				status,
				claimCount: claims.length,
				latestClaim: claims[0]
					? {
							id: claims[0].id,
							status: claims[0].status,
							referenceNumber: claims[0].referenceNumber,
							created_at: claims[0].created_at,
						}
					: null,
				missing,
				canInitiate: missing.length === 0,
				remaining: remaining.get(item.id) ?? null,
			};
		}),
		total,
		counts: { all, notInitiated, awaiting, inProgress, needsFixing },
	};
}

// ── initiating claims ────────────────────────────────────────────────────────

/** Creates the claim, its access token and the activity log for one retiree. */
async function createClaimForEnrollment(
	tx: Tx,
	enrollment: {
		id: string;
		workspaceId: string;
		ticketNumber: string;
		employeeName: string;
		grade: string | null;
		location: string | null;
		email: string | null;
		mobile: string | null;
		spouseCovered: boolean;
		spouseName: string | null;
	},
	userId: string,
) {
	const created = await tx.medicalClaim.create({
		data: {
			workspaceId: enrollment.workspaceId,
			initiatedById: userId,
			referenceNumber: generateMedicalClaimReferenceNumber(enrollment.employeeName),
			enrollmentId: enrollment.id,
			employeeName: enrollment.employeeName,
			ticketNumber: enrollment.ticketNumber,
			mobile: enrollment.mobile,
			email: enrollment.email,
			location: enrollment.location,
			// Spouse name is taken from the retiree's profile now (paused here):
			// ...(enrollment.spouseCovered && enrollment.spouseName ? { spouseName: enrollment.spouseName } : {}),
		},
	});

	// HR master grade wins; the list's grade is the fallback.
	const grade =
		(await resolveGradeForTicketNumber(tx, enrollment.ticketNumber)) ??
		enrollment.grade;
	if (grade) {
		const existingGuest = enrollment.mobile
			? await tx.guest.findUnique({
					where: { mobile: enrollment.mobile },
					select: { id: true },
				})
			: null;
		const eligibility = await computeMedicalClaimEligibility(tx, grade, {
			guestId: existingGuest?.id,
			ticketNumber: enrollment.ticketNumber,
			excludeClaimId: created.id,
			enrollmentId: enrollment.id,
			referenceDate: created.created_at,
		});
		if (eligibility) {
			await tx.medicalClaim.update({
				where: { id: created.id },
				data: { grade, ...eligibilityColumns(eligibility) },
			});
		}
	}

	const tokenRecord = await issueAccessToken(APP_KEY, created.id, tx);

	await tx.activityLog.create({
		data: {
			subjectType: APP_KEY,
			subjectId: created.id,
			actorId: userId,
			action: "MEDICAL_CLAIM_INITIATED",
		},
	});

	return { created, tokenRecord };
}

/**
 * The "Action Required" email sent on every enrolment initiation: the retiree
 * completes their profile (mandatory) and then the claim form, from one link.
 */
async function sendInitiationEmail(
	row: {
		email: string;
		employeeName: string;
		referenceNumber?: string | null;
		spouseCovered?: boolean;
	},
	token: string,
	userId: string,
) {
	await sendWorkflowMail(
		{
			to: row.email,
			subject: "Medical Claim — Action Required: complete your profile and claim",
			templateName: "medi-claim-initiation",
			templateData: {
				employeeName: row.employeeName,
				claimReference: row.referenceNumber ?? null,
				spouseCovered: Boolean(row.spouseCovered),
				formUrl: `${process.env.FRONTEND_URL}/medical-claim-form/${token}`,
			},
		},
		userId,
	);
}

export class OpenClaimExistsError extends ApiError {
	constructor() {
		super(
			409,
			"This retiree already has a claim waiting for them. Resend the link instead, or confirm to create another claim.",
		);
	}
}

/**
 * Initiates one claim from the list. Several open claims per retiree are
 * allowed (money is blocked while earlier ones are under review), so an
 * existing open claim only stops the call unless `allowAdditional` is set.
 */
export async function initiateEnrollment(params: {
	enrollmentId: string;
	workspaceId: string;
	userId: string;
	allowAdditional?: boolean;
}) {
	const { enrollmentId, workspaceId, userId, allowAdditional = false } = params;

	const result = await prisma.$transaction(async (tx) => {
		// Serialise concurrent initiations of the same retiree (double-click,
		// or Initiate-all overlapping a single initiate).
		await tx.$queryRaw`SELECT id FROM "MedicalInsuranceEnrollment" WHERE id = ${enrollmentId} FOR UPDATE`;

		const enrollment = await tx.medicalInsuranceEnrollment.findFirst({
			where: { id: enrollmentId, workspaceId },
		});
		if (!enrollment) throw new ApiError(404, "Enrollment not found");

		const current = getCurrentFinancialYear();
		if (enrollment.financialYear !== current) {
			throw new ApiError(
				400,
				`This entry is for the ${enrollment.financialYear}-${String((enrollment.financialYear + 1) % 100).padStart(2, "0")} list; claims can only be initiated from the current year's list.`,
			);
		}

		const missing = missingForInitiation(enrollment);
		if (missing.length) {
			throw new ApiError(
				400,
				`Add ${missing.join(" and ")} for this retiree before initiating.`,
			);
		}

		// TM age limit: checked on the initiation date when a date of birth is on record.
		await assertInitiationAgeAllowed(enrollment);

		if (!allowAdditional) {
			const open = await tx.medicalClaim.findFirst({
				where: { enrollmentId, status: OPEN_FOR_LINK },
				select: { id: true },
			});
			if (open) throw new OpenClaimExistsError();
		}

		const created = await createClaimForEnrollment(tx, enrollment, userId);
		return { ...created, spouseCovered: enrollment.spouseCovered };
	});

	// Email after commit, like the existing single initiation.
	await sendInitiationEmail(
		{
			email: result.created.email as string,
			employeeName: result.created.employeeName as string,
			referenceNumber: result.created.referenceNumber,
			spouseCovered: result.spouseCovered,
		},
		result.tokenRecord.token,
		userId,
	);

	return result.created;
}

/** What "Initiate all" would do right now, so the screen can say so before asking. */
export async function previewInitiateAll(workspaceId: string, financialYear: number) {
	const base = { workspaceId, financialYear };
	const [total, ready, alreadyInitiated, missingContact] = await Promise.all([
		prisma.medicalInsuranceEnrollment.count({ where: base }),
		prisma.medicalInsuranceEnrollment.count({
			where: { ...base, claims: { none: {} }, email: { not: null }, mobile: { not: null } },
		}),
		prisma.medicalInsuranceEnrollment.count({
			where: { ...base, claims: { some: {} } },
		}),
		prisma.medicalInsuranceEnrollment.count({
			where: { ...base, claims: { none: {} }, OR: [{ email: null }, { mobile: null }] },
		}),
	]);
	return { total, ready, alreadyInitiated, missingContact };
}

export type InitiateAllResult = {
	totalRows: number;
	processedRows: number;
	failedRows: number;
	errors: Array<{ row: number; field: string; message: string }>;
};

/**
 * Initiates every retiree on the current list who has no claim yet and has an
 * email and mobile. Runs in the worker. One row failing never stops the rest.
 */
export async function initiateAllEnrollments(params: {
	workspaceId: string;
	userId: string;
	financialYear: number;
}): Promise<InitiateAllResult> {
	const { workspaceId, userId, financialYear } = params;

	const targets = await prisma.medicalInsuranceEnrollment.findMany({
		where: {
			workspaceId,
			financialYear,
			claims: { none: {} },
			email: { not: null },
			mobile: { not: null },
		},
		select: { id: true, ticketNumber: true },
		orderBy: { ticketNumber: "asc" },
	});

	const errors: InitiateAllResult["errors"] = [];
	let processedRows = 0;
	for (let index = 0; index < targets.length; index++) {
		try {
			await initiateEnrollment({
				enrollmentId: targets[index].id,
				workspaceId,
				userId,
			});
			processedRows++;
		} catch (error) {
			errors.push({
				row: index + 1,
				field: targets[index].ticketNumber,
				message: error instanceof Error ? error.message : "Failed to initiate",
			});
		}
	}

	return {
		totalRows: targets.length,
		processedRows,
		failedRows: targets.length - processedRows,
		errors,
	};
}

// ── lookups used by the old initiation paths and the claim form ──────────────

/** The retiree's enrollment on the current financial year's list, if any. */
export async function findCurrentEnrollment(
	tx: Tx,
	workspaceId: string,
	ticketNumber: string | null | undefined,
) {
	const ticket = normalizeTicket(ticketNumber);
	if (!ticket) return null;
	return tx.medicalInsuranceEnrollment.findUnique({
		where: {
			workspaceId_financialYear_ticketNumber: {
				workspaceId,
				financialYear: getCurrentFinancialYear(),
				ticketNumber: ticket,
			},
		},
	});
}

/** Locks the retiree's enrollment row so two submissions can't both pass the limit check. */
export async function lockEnrollment(tx: Tx, enrollmentId: string | null | undefined) {
	if (!enrollmentId) return;
	await tx.$queryRaw`SELECT id FROM "MedicalInsuranceEnrollment" WHERE id = ${enrollmentId} FOR UPDATE`;
}
