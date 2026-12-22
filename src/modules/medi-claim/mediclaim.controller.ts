import { Request, Response, NextFunction } from "express";
import { randomUUID } from "crypto";
import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import { readStoredProfile } from "./mediclaim.profile";

import { resolveWorkspaceId } from "@import-export/export.controller";
import { notify } from "@notifications/notification.services";
import { addMailJob } from "@mail/mail.service";
import { sendWorkflowMail } from "@mail/workFlowEmail.services";
import { getSignedImageUrl } from "@shared/utils/aws-s3.services";
import { buildXlsxBuffer } from "@import-export/utils/xlsxWriter";
import { createPendingLog } from "@import-export/importExportLog.services";
import { mediclaimExportQueue } from "./mediclaimExport.queue";
import {
	issueAccessToken,
	markAccessTokenUsed,
} from "@shared/services/accessToken.services";
import { createGuestCredentials } from "@guest/guest.credential";
import {
	getActiveWorkflowForSubject,
	getResubmitAction,
	getResubmitStatus,
	resolveMedicalClaimPendingOn,
	computePendingOn,
	getPendingOnForMany,
} from "@workflow/workflowSubject.helper";
import {
	activateFirstStageForResubmit,
	notifyStageApprovers,
	assignWorkflow,
} from "@workflow/workflow.service";
import type { Prisma } from "../../prisma/generated/prisma/client";
import { APP_KEY } from "./mediclaim.routes";
import {
	findCurrentEnrollment,
	lockEnrollment,
} from "./mediclaim.enrollment.service";
import {
	claimFinancialYear,
	expireStaleInitiatedClaims,
} from "./mediclaim.yearEnd.service";
import {
	decideFirstSubmission,
	getYearEndState,
	mergeClaimMeta,
} from "./mediclaim.yearEnd";
import {
	assertCoverAllowedByEnrollment,
	assertSpectaclePatientsMatchCover,
	financialYearLabel,
	getCurrentFinancialYear,
	isEnrollmentEnforced,
} from "./mediclaim.enrollment.helper";

import {
	buildMedicalClaimWhereClause,
	parseMedicalClaimListingPaginationParams,
	resolveMedicalClaimListingOrderBy,
	MedicalClaimListingTab,
	MEDICAL_CLAIM_LISTING_TABS,
	resolveMedicalClaimSubjectIdsForApprovalTab,
	resolveOverdueMedicalClaimIds,
	generateMedicalClaimReferenceNumber,
	computeMedicalClaimEligibility,
	eligibilityColumns,
	type MedicalClaimEligibility,
	getLiveEligibilityForClaim,
	assertBillsWithinEligibility,
	upsertMedicalClaimBills,
	mapMedicalClaimToXlsxRow,
	MEDICAL_CLAIM_EXPORT_COLUMN_WIDTHS,
	resolveGradeForTicketNumber,
	summariseBills,
} from "./mediclaim.helper";
import { isAppAdministrator } from "@rbac/profile/accessPolicy";
import type { AccessActor } from "@rbac/profile/access.types";
import {
	CLAIM_STATUS,
	PENDING_CLAIM_STATUSES,
	IN_REVIEW_STATUSES,
	OVERDUE_STATUS_FILTER,
	SETTLED_CLAIM_STATUSES,
	claimStatusLabel,
	isUnlimitedGrade,
} from "./mediclaim.constants";
import { assertBillDatesAllowed, getBillDateWindow } from "./mediclaim.billRules";
import {
	isEscalationMember,
	listEscalationCandidates,
	loadEscalationHistory,
	loadEscalationTeam,
	saveEscalationTeam,
} from "./mediclaim.escalationTeam";
import { computeStageSla, type StageSla } from "./mediclaim.sla";
import {
	decideMedicalClaim,
	describeBillReview,
	getReviewContext,
	type DecisionAction,
	type DecisionLineInput,
} from "./mediclaim.review";
import { sendExpediteReminder } from "./mediclaim.reminders";
import { loadPastClaims } from "./mediclaim.history";
import {
	assertProfileCompleteForClaim,
	assertProfileCompleteForGuest,
	changeGuestMobile,
	getProfileForClaim,
	getProfileForGuest,
	isProfileRequired,
	saveProfileForClaim,
	saveProfileForGuest,
	sendMobileChangeOtp,
} from "./mediclaim.profile";

const attachSignedUrlsToBills = async <T extends { s3Key: string | null }>(
	bills: T[],
): Promise<Array<T & { fileUrl: string | null }>> =>
	Promise.all(
		bills.map(async (bill, index) => ({
			...bill,
			attachmentIndex: index,
			fileUrl: bill.s3Key ? await getSignedImageUrl(bill.s3Key) : null,
		})),
	);

/** True when the logged-in staff user administers the Medical Claim app. */
const isMedicalAdmin = (req: Request): boolean => {
	const user = req.user as unknown as AccessActor | undefined;
	return Boolean(user && isAppAdministrator(user, APP_KEY));
};

/** True when the logged-in staff user is on the medical escalation team. */
const isEscalation = async (req: Request): Promise<boolean> => {
	const userId = req.user?.id;
	if (!userId) return false;
	return isEscalationMember(userId, await resolveWorkspaceId(userId));
};

/** Administrators and the escalation team: all claims, reminders. */
const canOverseeClaims = async (req: Request): Promise<boolean> =>
	isMedicalAdmin(req) || (await isEscalation(req));

/** Bills as the claim pages read them: signed URL + review decision fields. */
const describeBills = async <T extends { s3Key: string | null; meta: unknown }>(
	bills: T[],
) => {
	const signed = await attachSignedUrlsToBills(bills);
	return signed.map((bill) => ({ ...bill, ...describeBillReview(bill.meta) }));
};

/** Rejected lines of a decided claim: the retiree raises them in a fresh claim. */
const rejectedLinesOf = (
	bills: Array<{
		id: string;
		billNo: string | null;
		claimHead: unknown;
		amount: unknown;
		remarks: string | null;
		meta: unknown;
	}>,
) =>
	bills
		.filter((bill) => describeBillReview(bill.meta).decision === "REJECTED")
		.map((bill) => ({
			id: bill.id,
			billNo: bill.billNo,
			claimHead: String(bill.claimHead),
			amount: Number(bill.amount ?? 0),
			remarks: bill.remarks,
		}));

/** Current-stage SLA per claim for a page of the listing (one query). */
async function slaForClaims(
	claimIds: string[],
	now: Date = new Date(),
): Promise<Record<string, { stageName: string | null; sla: StageSla } | undefined>> {
	if (!claimIds.length) return {};
	const workflows = await prisma.workflowInstance.findMany({
		where: {
			subjectType: APP_KEY,
			subjectId: { in: claimIds },
			isActive: true,
			status: "IN_PROGRESS",
		},
		select: {
			subjectId: true,
			currentStage: true,
			stages: {
				where: { isCurrentIteration: true, status: "IN_PROGRESS" },
				select: { stageOrder: true, stageName: true, startedAt: true },
			},
		},
	});
	const out: Record<string, { stageName: string | null; sla: StageSla } | undefined> = {};
	for (const workflow of workflows) {
		const stage = workflow.stages.find((item) => item.stageOrder === workflow.currentStage);
		if (stage?.startedAt) {
			out[workflow.subjectId] = {
				stageName: stage.stageName,
				sla: computeStageSla(stage.startedAt, now),
			};
		}
	}
	return out;
}

/** Validates ?tab= (only administrators and the escalation team open "allClaims"). */
const resolveListingTab = async (
	req: Request,
	raw: unknown,
): Promise<MedicalClaimListingTab> => {
	const tab = ((raw as string) || "claims") as MedicalClaimListingTab;
	if (!MEDICAL_CLAIM_LISTING_TABS.includes(tab)) {
		throw new ApiError(400, `Unknown tab "${String(raw)}"`);
	}
	if (tab === "allClaims" && !(await canOverseeClaims(req))) {
		throw new ApiError(
			403,
			"Only Medical Claim administrators and the escalation team can see all claims",
		);
	}
	return tab;
};

/** What the claim form needs from the retiree's enrollment: is the spouse covered, and which year. */
const loadEnrollmentSummary = async (enrollmentId: string | null) => {
	if (!enrollmentId) return null;
	const row = await prisma.medicalInsuranceEnrollment.findUnique({
		where: { id: enrollmentId },
		select: { financialYear: true, meta: true },
	});
	if (!row) return null;
	// Spouse cover comes from the retiree's profile (the HR list no longer holds it).
	const profile = readStoredProfile(row.meta);
	return {
		financialYear: row.financialYear,
		spouseCovered: profile.spouseCovered === true,
		spouseName: profile.spouseName ?? null,
	};
};

// POST /medical-claims — staff initiates
export const initiateMedicalClaim = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		const workspaceId = await resolveWorkspaceId(userId as string);
		if (!userId) throw new ApiError(401, "Unauthorized");

		const { employeeName, mobile, email } = req.body;
		if (!employeeName || !mobile || !email) {
			throw new ApiError(400, "Employee name, mobile and email are required");
		}

		// Retirees on this financial year's enrollment list are linked to it (so
		// spouse cover, limits and year-end all follow the list). When enforcement
		// is on, a retiree who is not on the list cannot be initiated.
		const enrollment = await findCurrentEnrollment(
			prisma,
			workspaceId,
			req.body.ticketNumber,
		);
		if (isEnrollmentEnforced()) {
			if (!enrollment) {
				throw new ApiError(
					400,
					`${req.body.ticketNumber ? String(req.body.ticketNumber).trim().toUpperCase() : "This retiree"} is not on the ${financialYearLabel(getCurrentFinancialYear())} enrollment list. Add them under Retiree Enrollment first.`,
				);
			}
			if (enrollment.mobile && enrollment.mobile !== String(mobile).trim()) {
				throw new ApiError(
					400,
					"The mobile number doesn't match the enrollment list for this retiree.",
				);
			}
		}
		const ticketNumber = enrollment?.ticketNumber ?? req.body.ticketNumber;

		const result = await prisma.$transaction(async (tx) => {
			const referenceNumber = generateMedicalClaimReferenceNumber(employeeName);
			const created = await tx.medicalClaim.create({
				data: {
					workspaceId,
					initiatedById: userId,
					referenceNumber,
					employeeName,
					ticketNumber,
					mobile,
					email,
					enrollmentId: enrollment?.id,
				},
			});

			if (ticketNumber) {
				const grade = await resolveGradeForTicketNumber(tx, ticketNumber);
				if (grade) {
					// A returning retiree already has a Guest (keyed by mobile), so
					// their earlier claims — settled and in progress — count at
					// initiation too, not only once the form is submitted.
					const existingGuest = await tx.guest.findUnique({
						where: { mobile },
						select: { id: true },
					});
					const eligibility = await computeMedicalClaimEligibility(tx, grade, {
						guestId: existingGuest?.id,
						ticketNumber,
						excludeClaimId: created.id,
						enrollmentId: enrollment?.id,
						referenceDate: created.created_at,
					});
					if (eligibility) {
						await tx.medicalClaim.update({
							where: { id: created.id },
							data: { grade, ...eligibilityColumns(eligibility) },
						});
					}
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
		});

		await sendWorkflowMail(
			{
				to: email,
				subject: "Medical Claim — Action Required",
				templateName: "medi-claim-initiation",
				templateData: {
					employeeName,
					claimReference: result.created.referenceNumber,
					spouseCovered: false,
					formUrl: `${process.env.FRONTEND_URL}/medical-claim-form/${result.tokenRecord.token}`,
				},
			},
			userId,
		);

		res.status(201).json({
			success: true,
			message: "Medical claim initiated and link has been sent to their email!",
			data: result.created,
		});
	} catch (error) {
		next(error);
	}
};

// POST /medical-claims/:id/resend-link
export const resendMedicalClaimLink = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		const { id } = req.params;
		if (!userId) throw new ApiError(401, "Unauthorized");

		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");
		if (claim.status !== "AWAITING_EX_EMPLOYEE") {
			throw new ApiError(
				400,
				"This claim is no longer awaiting the ex-employee's submission",
			);
		}

		const tokenRecord = await issueAccessToken(APP_KEY, claim.id);

		await sendWorkflowMail(
			{
				to: claim.email as string,
				subject: "Medical Claim — Action Required (Reminder)",
				templateName: "medi-claim-initiation",
				templateData: {
					employeeName: claim.employeeName,
					claimReference: claim.referenceNumber,
					formUrl: `${process.env.FRONTEND_URL}/medical-claim-form/${tokenRecord.token}`,
				},
			},
			claim.initiatedById,
		);

		await prisma.activityLog.create({
			data: {
				subjectType: APP_KEY,
				subjectId: claim.id,
				actorId: userId,
				action: "MEDICAL_CLAIM_LINK_RESENT",
			},
		});

		res
			.status(200)
			.json({ success: true, message: "Link resent successfully" });
	} catch (error) {
		next(error);
	}
};

// GET /medical-claims/public/:token
export const getMedicalClaimFormByToken = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { id: claimId } = req.medicalClaimAccessToken!.claim;
		const claim = await prisma.medicalClaim.findUnique({
			where: { id: claimId },
			include: { bills: true },
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");

		const billsWithSignedUrls = await describeBills(claim.bills);

		// The stored eligibleAmount / alreadySettled are a snapshot from
		// initiation and go stale (e.g. another claim was submitted since), so
		// the form gets live numbers, including what is currently on hold.
		const liveEligibility = await getLiveEligibilityForClaim(prisma, claim);
		const enrollment = await loadEnrollmentSummary(claim.enrollmentId);
		const [profile, pastClaims] = await Promise.all([
			getProfileForClaim(claim.id),
			loadPastClaims(claim),
		]);

		// Year-end reminder banner + whether this claim can still be submitted.
		const decision = decideFirstSubmission({
			claimFinancialYear: claimFinancialYear({ enrollment, created_at: claim.created_at }),
		});

		res.status(200).json({
			success: true,
			data: {
				...claim,
				bills: billsWithSignedUrls,
				liveEligibility,
				enrollment,
				profile,
				profileRequired: isProfileRequired(),
				pastClaims,
				unlimited: isUnlimitedGrade(claim.grade),
				billDateWindow: getBillDateWindow(),
				yearEnd: {
					...getYearEndState(),
					canSubmit: decision.allowed,
					blockedMessage: decision.allowed ? null : decision.message,
				},
			},
		});
	} catch (error) {
		next(error);
	}
};

/**
 * Cover rules tied to the retiree's enrollment: SPOUSE / BOTH only when the
 * spouse premium is paid; a spectacles line's person must match the cover.
 * Claims made before enrollments existed (no enrollmentId) skip the spouse
 * rule but still get the cover/person consistency check.
 */
const assertClaimMatchesEnrollment = async (
	tx: Prisma.TransactionClient,
	enrollmentId: string | null,
	claimCover: string | null | undefined,
	bills: Array<{ claimHead: unknown; patient?: unknown }>,
) => {
	if (enrollmentId) {
		const enrollment = await tx.medicalInsuranceEnrollment.findUnique({
			where: { id: enrollmentId },
			select: { meta: true },
		});
		if (enrollment) {
			assertCoverAllowedByEnrollment(
				claimCover,
				readStoredProfile(enrollment.meta).spouseCovered === true,
			);
		}
	}
	assertSpectaclePatientsMatchCover(bills, claimCover);
};

// POST /medical-claims/public/:token/submit
// Workflow starts immediately on submission — no manual initiator review
// gate, unlike vendor onboarding (explicit product decision).
export const submitMedicalClaimForm = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { claim, id: tokenId } = req.medicalClaimAccessToken!;
		const {
			grade,
			location,
			patientName,
			claimCover,
			spouseName,
			medicalAdvanceTaken,
			mobile,
			email,
			declarationAccepted,
			signatureName,
			signatureDate,
		} = req.body;
		const bills = req.body.bills ? JSON.parse(req.body.bills) : [];
		const files = (req.files as Express.Multer.File[]) ?? [];

		if (!declarationAccepted)
			throw new ApiError(400, "Declaration must be accepted before submitting");
		if (!Array.isArray(bills) || bills.length === 0) {
			throw new ApiError(400, "At least one claim head entry is required");
		}
		if (!grade)
			throw new ApiError(400, "Grade is required to compute eligibility");
		if (!mobile) throw new ApiError(400, "A mobile number is required");

		// Only bills dated within the last 3 months, never in the future.
		assertBillDatesAllowed(bills, new Date());
		// The retiree must have completed their profile first.
		await assertProfileCompleteForClaim(claim.id);

		// Applies to the FIRST submission only (this endpoint is only reachable
		// while the claim is AWAITING_EX_EMPLOYEE). The claim is counted in the
		// year of its list; once that year has ended it can't be submitted.
		const submissionEnrollment = await loadEnrollmentSummary(claim.enrollmentId);
		const submissionYear = claimFinancialYear({
			enrollment: submissionEnrollment,
			created_at: claim.created_at,
		});
		const decision = decideFirstSubmission({
			claimFinancialYear: submissionYear,
		});
		if (!decision.allowed) {
			if (decision.reason === "EXPIRED") {
				await expireStaleInitiatedClaims(new Date(), true);
			}
			throw new ApiError(decision.status, decision.message);
		}

		let guestPlainPassword: string | null = null;

		const result = await prisma.$transaction(async (tx) => {
			// ── Guest linking — identity key is mobile, same as vendor onboarding ──
			const existingGuest = await tx.guest.findUnique({ where: { mobile } });
			const guest =
				existingGuest ??
				(await tx.guest.create({ data: { mobile, email, name: patientName } }));

			if (!existingGuest && email) {
				const { plainPassword, hashedPassword } =
					await createGuestCredentials();
				await tx.guest.update({
					where: { id: guest.id },
					data: { password: hashedPassword },
				});
				guestPlainPassword = plainPassword;
			}

			// Serialise this retiree's submissions: two claims sent at the same
			// moment must not both pass the limit check.
			await lockEnrollment(tx, claim.enrollmentId);
			await assertClaimMatchesEnrollment(tx, claim.enrollmentId, claimCover, bills);

			const eligibility = await computeMedicalClaimEligibility(tx, grade, {
				guestId: guest.id,
				ticketNumber: claim.ticketNumber ?? undefined,
				excludeClaimId: claim.id,
				enrollmentId: claim.enrollmentId,
				// First submission: the claim counts from today, in its list's year.
				referenceDate: new Date(),
			});
			if (!eligibility)
				throw new ApiError(
					400,
					`No eligibility configured for grade "${grade}"`,
				);

			// Server-side limit check: amounts on hold in the retiree's other
			// in-progress claims are unavailable, and hospitalisation is EG-only
			// with its own ₹1.25 lakh limit.
			assertBillsWithinEligibility(bills, grade, eligibility);

			const updated = await tx.medicalClaim.update({
				where: { id: claim.id },
				data: {
					guestId: guest.id,
					grade,
					location,
					patientName,
					claimCover,
					spouseName,
					medicalAdvanceTaken,
					...eligibilityColumns(eligibility),
					declarationAcceptedAt: new Date(),
					signatureName,
					signatureDate,
					submittedAt: new Date(),
					meta: mergeClaimMeta(claim.meta, {
						eligibilityYear: submissionYear,
					}) as Prisma.InputJsonValue,
					status: "IN_PROGRESS",
				},
			});

			const totalClaimed = await upsertMedicalClaimBills(
				tx,
				updated.id,
				bills,
				files,
				{ requireAttachment: true },
			);
			await tx.medicalClaim.update({
				where: { id: updated.id },
				data: { totalClaimed },
			});

			await markAccessTokenUsed(tokenId, tx);

			const app = await tx.app.findUnique({
				where: { key: APP_KEY },
				select: { id: true },
			});
			if (!app) {
				throw new ApiError(404, `App "${APP_KEY}" not found`);
			}

			// Workflow assignment — same marker vendor onboarding's sendForApproval
			// uses; assignWorkflow's real signature wasn't in the files reviewed
			const assigned = await assignWorkflow(tx, {
				subjectType: APP_KEY,
				subjectId: updated.id,
				workspaceId: updated.workspaceId,
				appId: app.id,
				userId: updated.initiatedById,
			});

			await tx.activityLog.create({
				data: {
					subjectType: APP_KEY,
					subjectId: updated.id,
					actorId: null,
					action: "MEDICAL_CLAIM_SUBMITTED",
				},
			});

			await notify({
				workspaceId: updated.workspaceId,
				recipientId: updated.initiatedById,
				type: "GENERIC",
				title: "Medical claim submitted",
				body: `${updated.employeeName ?? "The ex-employee"} has submitted their medical claim. It is now in the approval workflow.`,
			});

			return { updated, assigned };
		});

		if (result.assigned.stageOneId) {
			await notifyStageApprovers({
				workflowId: result.assigned.workflowInstance.id,
				subjectType: APP_KEY,
				subjectId: result.updated.id,
				appId: APP_KEY,
				stageId: result.assigned.stageOneId,
				approverIds: result.assigned.stageOneApproverIds,
			});
		}

		if (guestPlainPassword) {
			await addMailJob({
				to: email,
				subject: "Your Guest Portal Login",
				templateName: "guest-credentials",
				templateData: {
					email,
					password: guestPlainPassword,
					loginUrl: `${process.env.FRONTEND_URL}/guest/login`,
				},
			});
		}

		res
			.status(200)
			.json({ success: true, message: "Claim submitted successfully" });
	} catch (error) {
		next(error);
	}
};

// PATCH /medical-claims/public/:token/draft
export const saveMedicalClaimDraft = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { claim } = req.medicalClaimAccessToken!;
		const {
			grade,
			location,
			patientName,
			claimCover,
			spouseName,
			medicalAdvanceTaken,
			mobile,
			email,
		} = req.body;
		const bills = req.body.bills ? JSON.parse(req.body.bills) : [];
		const files = (req.files as Express.Multer.File[]) ?? [];

		if (!Array.isArray(bills)) {
			throw new ApiError(400, "Bills must be an array");
		}

		// Drafts are deliberately not limit-checked (partial saves are expected);
		// a draft never holds money — only a submitted claim does.
		await prisma.$transaction(async (tx) => {
			await tx.medicalClaim.update({
				where: { id: claim.id },
				data: {
					grade,
					location,
					patientName,
					claimCover,
					spouseName,
					medicalAdvanceTaken,
					mobile,
					email,
				},
			});

			await upsertMedicalClaimBills(tx, claim.id, bills, files, {
				requireAttachment: false,
			});
		});

		res.status(200).json({ success: true, message: "Draft saved" });
	} catch (error) {
		next(error);
	}
};

// GET /medical-claims — staff listing
export const listMedicalClaims = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		const workspaceId = await resolveWorkspaceId(userId as string);
		if (!userId) throw new ApiError(401, "Unauthorized");

		await expireStaleInitiatedClaims();

		const tab = await resolveListingTab(req, req.query.tab);
		const search = (req.query.search as string) || "";
		const status = ((req.query.status as string) || "").trim().toUpperCase();
		const { reqPageIndex, reqPageSize } =
			parseMedicalClaimListingPaginationParams(
				req.query.page_index as string,
				req.query.page_size as string,
			);

		const approvalSubjectIds =
			tab === "pendingOnMe" || tab === "approvedByMe"
				? await resolveMedicalClaimSubjectIdsForApprovalTab(userId, tab)
				: undefined;
		const overdueClaimIds =
			status === OVERDUE_STATUS_FILTER
				? await resolveOverdueMedicalClaimIds(workspaceId)
				: undefined;

		const where = buildMedicalClaimWhereClause(
			workspaceId,
			userId,
			tab,
			search,
			approvalSubjectIds,
			{ status, overdueClaimIds },
		);

		const orderBy = resolveMedicalClaimListingOrderBy(
			req.query.sortBy as string,
			req.query.sortOrder as string,
		);

		const [items, total] = await Promise.all([
			prisma.medicalClaim.findMany({
				where,
				skip: reqPageIndex * reqPageSize,
				take: reqPageSize,
				orderBy,
				include: {
					bills: {
						select: { amount: true, approved: true, approvedClaimAmount: true, meta: true },
					},
				},
			}),
			prisma.medicalClaim.count({ where }),
		]);

		const ids = items.map((item) => item.id);
		const [pendingOnBySubjectId, slaBySubjectId] = await Promise.all([
			getPendingOnForMany(APP_KEY, ids),
			slaForClaims(ids),
		]);
		const canRemind = await canOverseeClaims(req);

		const itemsWithPendingOn = items.map(({ bills, ...item }) => {
			const meta = (item.meta ?? {}) as { lastReminderAt?: string };
			return {
				...item,
				...summariseBills(bills, SETTLED_CLAIM_STATUSES.includes(item.status)),
				statusLabel: claimStatusLabel(item.status),
				unlimited: isUnlimitedGrade(item.grade),
				pendingOn: resolveMedicalClaimPendingOn(
					item.status,
					pendingOnBySubjectId[item.id],
				),
				currentStage: slaBySubjectId[item.id]?.stageName ?? null,
				sla: IN_REVIEW_STATUSES.includes(item.status)
					? (slaBySubjectId[item.id]?.sla ?? null)
					: null,
				lastReminderAt: meta.lastReminderAt ?? null,
				canRemind,
			};
		});

		res.status(200).json({
			success: true,
			data: itemsWithPendingOn,
			total,
			page_index: reqPageIndex,
			page_size: reqPageSize,
		});
	} catch (error) {
		next(error);
	}
};

// GET /medical-claims/:id
export const getMedicalClaimById = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { id } = req.params;
		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
			include: { bills: true },
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");

		const activeWorkflow = await getActiveWorkflowForSubject(APP_KEY, claim.id);
		const billsWithSignedUrls = await describeBills(claim.bills);
		const pendingOn = resolveMedicalClaimPendingOn(
			claim.status,
			computePendingOn(activeWorkflow),
		);
		const [liveEligibility, review, pastClaims, retireeProfile, enrollment] =
			await Promise.all([
				getLiveEligibilityForClaim(prisma, claim),
				getReviewContext(claim, req.user?.id ?? null),
				loadPastClaims(claim),
				getProfileForClaim(claim.id).catch(() => null),
				loadEnrollmentSummary(claim.enrollmentId),
			]);
		const isAdmin = isMedicalAdmin(req);
		const escalation = await isEscalation(req);

		res.status(200).json({
			success: true,
			data: {
				...claim,
				bills: billsWithSignedUrls,
				activeWorkflow,
				pendingOn,
				liveEligibility,
				enrollment,
				statusLabel: claimStatusLabel(claim.status),
				unlimited: isUnlimitedGrade(claim.grade),
				review,
				pastClaims,
				retireeProfile,
				rejectedLines: SETTLED_CLAIM_STATUSES.includes(claim.status)
					? rejectedLinesOf(claim.bills)
					: [],
				// Administrators and the escalation team: "Send reminder" (expedite).
				canRemind:
					(isAdmin || escalation) &&
					[
						CLAIM_STATUS.AWAITING_EX_EMPLOYEE,
						CLAIM_STATUS.CLARIFICATION_REQUESTED,
						...IN_REVIEW_STATUSES,
					].includes(claim.status),
				isAdmin,
				isEscalation: escalation,
			},
		});
	} catch (error) {
		next(error);
	}
};

// GET /medical-claims/export/:id — single-record XLSX download.
// Synchronous (no queue): a single row is cheap to build, so this mirrors
// exportVendorOnboardingById rather than the queued bulk export below.
export const exportMedicalClaimById = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		const { id } = req.params;
		if (!userId) throw new ApiError(401, "Unauthorized");

		const workspaceId = await resolveWorkspaceId(userId);

		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
			include: {
				bills: {
					select: { amount: true, approved: true, approvedClaimAmount: true, meta: true },
				},
			},
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");
		if (claim.workspaceId !== workspaceId) {
			throw new ApiError(
				403,
				"Medical claim does not belong to your workspace",
			);
		}

		const sla = (await slaForClaims([claim.id]))[claim.id];
		const row = mapMedicalClaimToXlsxRow(claim, {
			...summariseBills(claim.bills, SETTLED_CLAIM_STATUSES.includes(claim.status)),
			stageName: sla?.stageName ?? null,
			slaDueAt: sla ? sla.sla.dueAt : null,
			slaOverdue: sla ? sla.sla.overdue : null,
		});

		const buffer = buildXlsxBuffer([
			{
				name: "MedicalClaim",
				rows: [row],
				columnWidths: MEDICAL_CLAIM_EXPORT_COLUMN_WIDTHS,
			},
		]);

		const filename = `medical-claim-${claim.referenceNumber}.xlsx`;

		res.status(200);
		res.setHeader(
			"Content-Type",
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		);
		res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
		res.send(buffer);
	} catch (error) {
		next(error);
	}
};

// POST /medical-claims/export — enqueues a bulk export scoped to the same
// tab/search filters as listMedicalClaims ("export what I'm currently
// looking at"). Mirrors enqueueVendorOnboardingExport.
export const enqueueMedicalClaimExport = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		if (!userId) throw new ApiError(401, "Unauthorized");

		const {
			search = "",
			format = "xlsx",
			status: rawStatus = "",
		}: {
			search?: string;
			format?: "csv" | "xlsx";
			status?: string;
		} = req.body;
		const tab = await resolveListingTab(req, req.body?.tab);
		const status = String(rawStatus ?? "").trim().toUpperCase();

		if (!["csv", "xlsx"].includes(format)) {
			throw new ApiError(400, "format must be 'csv' or 'xlsx'");
		}

		const workspaceId = await resolveWorkspaceId(userId);

		const approvalSubjectIds =
			tab === "pendingOnMe" || tab === "approvedByMe"
				? await resolveMedicalClaimSubjectIdsForApprovalTab(userId, tab)
				: undefined;
		const overdueClaimIds =
			status === OVERDUE_STATUS_FILTER
				? await resolveOverdueMedicalClaimIds(workspaceId)
				: undefined;

		// jobId generated up front, log row created before enqueue — same fix
		// as export.controller.ts's enqueueEpcExport, avoiding the race where
		// the worker could pick up the job before the log row exists.
		const jobId = randomUUID();

		const logId = await createPendingLog({
			type: "MEDICAL_CLAIM_EXPORT",
			triggeredById: userId,
			workspaceId,
			jobId,
		});

		const job = await mediclaimExportQueue.add(
			"medical-claim-export",
			{
				workspaceId,
				userId,
				tab,
				search,
				status,
				approvalSubjectIds,
				overdueClaimIds,
				format,
				requestedBy: userId,
				logId,
			},
			{ jobId },
		);

		res.status(202).json({
			success: true,
			message: "Medical claim export job queued",
			jobId: job.id,
			logId,
			pollUrl: `/api/v1/medical-claims/export/status/${job.id}`,
		});
	} catch (error) {
		next(error);
	}
};

// GET /medical-claims/export/status/:jobId
export const getMedicalClaimExportStatus = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		if (!userId) throw new ApiError(401, "Unauthorized");

		const { jobId } = req.params;
		const job = await mediclaimExportQueue.getJob(jobId as string);

		if (!job) throw new ApiError(404, "Export job not found");

		const state = await job.getState();
		const progress = job.progress as Record<string, unknown>;

		res.status(200).json({
			success: true,
			jobId,
			status: state,
			downloadUrl: progress?.downloadUrl ?? null,
			failedReason: state === "failed" ? job.failedReason : undefined,
		});
	} catch (error) {
		next(error);
	}
};

// POST /medical-claims/:id/close
export const closeMedicalClaim = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		const { id } = req.params;
		if (!userId) throw new ApiError(401, "Unauthorized");

		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");
		// The HR initiator closes the claim; a Medical Claim administrator can too.
		if (claim.initiatedById !== userId && !isMedicalAdmin(req))
			throw new ApiError(403, "You do not have access to this request");
		if (claim.status !== "APPROVED") {
			throw new ApiError(400, "Only an approved claim can be closed");
		}

		await prisma.$transaction(async (tx) => {
			await tx.medicalClaim.update({
				where: { id: claim.id },
				data: { status: "CLOSED" },
			});
			await tx.activityLog.create({
				data: {
					subjectType: APP_KEY,
					subjectId: claim.id,
					actorId: userId,
					action: "MEDICAL_CLAIM_CLOSED",
				},
			});
		});

		res.status(200).json({ success: true, message: "Claim closed" });
	} catch (error) {
		next(error);
	}
};

// GET /medical-claims/guest
export const listGuestMedicalClaims = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const guestId = req.guest!.id;
		// ?view=pending | past (guest sidebar pages); anything else = all.
		const view = String(req.query.view ?? "").toLowerCase();
		const statusFilter =
			view === "pending"
				? { status: { in: [...PENDING_CLAIM_STATUSES] } }
				: view === "past"
					? { status: { in: [CLAIM_STATUS.APPROVED, CLAIM_STATUS.REJECTED, CLAIM_STATUS.CLOSED] } }
					: {};
		const claims = await prisma.medicalClaim.findMany({
			where: { guestId, ...statusFilter },
			orderBy: { created_at: "desc" },
			include: {
				bills: {
					select: { amount: true, approved: true, approvedClaimAmount: true, meta: true },
				},
			},
		});
		res.status(200).json({
			success: true,
			data: claims.map(({ bills, ...claim }) => {
				const decided = SETTLED_CLAIM_STATUSES.includes(claim.status);
				const summary = summariseBills(bills, decided);
				return {
					...claim,
					statusLabel: claimStatusLabel(claim.status),
					billCount: summary.billCount,
					approvedBillCount: summary.approvedBillCount,
					rejectedBillCount: summary.rejectedBillCount,
					totalApprovedAmount: summary.totalApproved,
					isApproved: decided,
				};
			}),
		});
	} catch (error) {
		next(error);
	}
};

// GET /medical-claims/guest/:id
export const getGuestMedicalClaimById = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const guestId = req.guest!.id;
		const { id } = req.params;

		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
			include: { bills: true },
		});
		if (!claim || claim.guestId !== guestId)
			throw new ApiError(404, "Claim not found");

		const latestClarification = await prisma.activityLog.findFirst({
			where: {
				subjectType: APP_KEY,
				subjectId: claim.id,
				action: "CLARIFY",
			},
			orderBy: { createdAt: "desc" },
			select: { metadata: true, createdAt: true },
		});

		const billsWithSignedUrls = await describeBills(claim.bills);
		const liveEligibility = await getLiveEligibilityForClaim(prisma, claim);
		const enrollment = await loadEnrollmentSummary(claim.enrollmentId);
		const pastClaims = await loadPastClaims(claim);

		res.status(200).json({
			success: true,
			data: {
				...claim,
				statusLabel: claimStatusLabel(claim.status),
				unlimited: isUnlimitedGrade(claim.grade),
				correctionReason:
					(latestClarification?.metadata as { reason?: string } | null)
						?.reason ?? null,
				bills: billsWithSignedUrls,
				liveEligibility,
				enrollment,
				pastClaims,
				// Approved with some lines rejected: the retiree raises those in a fresh claim.
				rejectedLines: SETTLED_CLAIM_STATUSES.includes(claim.status)
					? rejectedLinesOf(claim.bills)
					: [],
				billDateWindow:
					claim.status === CLAIM_STATUS.CLARIFICATION_REQUESTED
						? getBillDateWindow(claim.submittedAt ?? new Date())
						: null,
			},
		});
	} catch (error) {
		next(error);
	}
};

// PATCH /medical-claims/guest/:id/resubmit — after CLARIFICATION_REQUESTED
export const resubmitGuestMedicalClaim = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const guestId = req.guest!.id;
		const { id } = req.params;
		const {
			grade,
			location,
			patientName,
			claimCover,
			spouseName,
			medicalAdvanceTaken,
		} = req.body;
		const bills = req.body.bills ? JSON.parse(req.body.bills) : [];
		const files = (req.files as Express.Multer.File[]) ?? [];

		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
		});
		if (!claim) throw new ApiError(404, "Claim not found");
		if (claim.guestId !== guestId)
			throw new ApiError(403, "This claim doesn't belong to you");
		if (claim.status !== "CLARIFICATION_REQUESTED") {
			throw new ApiError(400, "This claim is not currently open for edits");
		}
		if (!Array.isArray(bills) || bills.length === 0) {
			throw new ApiError(400, "At least one claim head entry is required");
		}
		// The 3-month window counts from the claim's first submission, so a
		// clarification never makes the original bills too old.
		assertBillDatesAllowed(bills, claim.submittedAt ?? new Date());

		await prisma.$transaction(async (tx) => {
			// excludeClaimId keeps this claim's own bills out of the hold, so
			// resubmitting never counts the claim against itself.
			await lockEnrollment(tx, claim.enrollmentId);
			await assertClaimMatchesEnrollment(tx, claim.enrollmentId, claimCover, bills);

			const eligibility = await computeMedicalClaimEligibility(tx, grade, {
				guestId,
				ticketNumber: claim.ticketNumber ?? undefined,
				excludeClaimId: claim.id,
				enrollmentId: claim.enrollmentId,
				// A March claim resubmitted in April is still a March claim.
				referenceDate: claim.submittedAt ?? claim.created_at,
			});
			if (!eligibility)
				throw new ApiError(
					400,
					`No eligibility configured for grade "${grade}"`,
				);

			assertBillsWithinEligibility(bills, grade, eligibility);

			const totalClaimed = await upsertMedicalClaimBills(
				tx,
				claim.id,
				bills,
				files,
				{ requireAttachment: true },
			);

			await tx.medicalClaim.update({
				where: { id: claim.id },
				data: {
					grade,
					location,
					patientName,
					claimCover,
					spouseName,
					medicalAdvanceTaken,
					...eligibilityColumns(eligibility),
					totalClaimed,
				},
			});

			const activeWorkflow = await tx.workflowInstance.findFirst({
				where: {
					subjectType: APP_KEY,
					subjectId: claim.id,
					isActive: true,
				},
				select: { id: true },
			});
			if (!activeWorkflow)
				throw new ApiError(404, "No active workflow found for this claim");

			await activateFirstStageForResubmit(
				tx,
				activeWorkflow.id,
				{ type: "guest", id: guestId },
				getResubmitAction(APP_KEY),
				getResubmitStatus(APP_KEY),
			);

			await notify({
				workspaceId: claim.workspaceId,
				recipientId: claim.initiatedById,
				type: "GENERIC",
				title: "Medical claim resubmitted",
				body: `${claim.employeeName ?? "The ex-employee"} has resubmitted their claim after clarification. It is back in the approval workflow.`,
			});
		});

		res.status(200).json({
			success: true,
			message: "Claim updated and resubmitted for approval",
		});
	} catch (error) {
		next(error);
	}
};

// PATCH /medical-claims/:id/bills/approved-amounts
// Non-external approvers only, on the claim's currently active stage —
// separate step before the approve action itself, per product decision.
export const setMedicalClaimBillApprovedAmounts = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		const { id } = req.params;
		const { bills } = req.body; // [{ billId, approvedClaimAmount }]
		if (!userId) throw new ApiError(401, "Unauthorized");
		if (!Array.isArray(bills) || bills.length === 0) {
			throw new ApiError(400, "At least one bill amount is required");
		}

		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");

		const activeWorkflow = await prisma.workflowInstance.findFirst({
			where: {
				subjectType: "MEDICAL_CLAIM",
				subjectId: claim.id,
				isActive: true,
			},
			select: { id: true },
		});
		if (!activeWorkflow)
			throw new ApiError(404, "No active workflow found for this claim");

		const approval = await prisma.approval.findFirst({
			where: {
				approverId: userId,
				isExternalApprover: false,
				stage: {
					workflowId: activeWorkflow.id,
					isCurrentIteration: true,
					status: "IN_PROGRESS",
				},
			},
		});
		if (!approval) {
			throw new ApiError(
				403,
				"You are not authorized to edit amounts for this claim's current stage",
			);
		}

		const claimBillIds = new Set(
			(
				await prisma.medicalClaimBill.findMany({
					where: { claimId: claim.id },
					select: { id: true },
				})
			).map((b) => b.id),
		);
		const invalid = bills.find((b: any) => !claimBillIds.has(b.billId));
		if (invalid)
			throw new ApiError(
				400,
				`Bill ${invalid.billId} does not belong to this claim`,
			);

		const claimBills = await prisma.medicalClaimBill.findMany({
			where: { claimId: claim.id },
			select: { id: true, amount: true },
		});
		const amountByBillId = new Map(claimBills.map((b) => [b.id, b.amount]));

		await Promise.all(
			bills.map((b: any) =>
				prisma.medicalClaimBill.update({
					where: { id: b.billId },
					data: {
						approved: true,
						approvedClaimAmount:
							b.approvedClaimAmount ?? amountByBillId.get(b.billId),
					},
				}),
			),
		);

		res
			.status(200)
			.json({ success: true, message: "Approved amounts updated" });
	} catch (error) {
		next(error);
	}
};

// PATCH /medical-claims/:id/bills/remarks
// Non-external approvers only, on the claim's currently active stage — same
// authorization scope as setMedicalClaimBillApprovedAmounts, kept as a
// separate endpoint per product decision (remarks and amounts are distinct
// actions even though they're reviewed together in the same UI pass).
export const setMedicalClaimBillRemarks = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		const { id } = req.params;
		const { bills } = req.body; // [{ billId, remarks }]
		if (!userId) throw new ApiError(401, "Unauthorized");
		if (!Array.isArray(bills) || bills.length === 0) {
			throw new ApiError(400, "At least one bill remark is required");
		}

		const claim = await prisma.medicalClaim.findUnique({
			where: { id: id as string },
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");

		const activeWorkflow = await prisma.workflowInstance.findFirst({
			where: {
				subjectType: "MEDICAL_CLAIM",
				subjectId: claim.id,
				isActive: true,
			},
			select: { id: true },
		});
		if (!activeWorkflow)
			throw new ApiError(404, "No active workflow found for this claim");

		const approval = await prisma.approval.findFirst({
			where: {
				approverId: userId,
				isExternalApprover: false,
				stage: {
					workflowId: activeWorkflow.id,
					isCurrentIteration: true,
					status: "IN_PROGRESS",
				},
			},
		});
		if (!approval) {
			throw new ApiError(
				403,
				"You are not authorized to edit remarks for this claim's current stage",
			);
		}

		const claimBillIds = new Set(
			(
				await prisma.medicalClaimBill.findMany({
					where: { claimId: claim.id },
					select: { id: true },
				})
			).map((b) => b.id),
		);
		const invalid = bills.find((b: any) => !claimBillIds.has(b.billId));
		if (invalid) {
			throw new ApiError(
				400,
				`Bill ${invalid.billId} does not belong to this claim`,
			);
		}

		await Promise.all(
			bills.map((b: any) =>
				prisma.medicalClaimBill.update({
					where: { id: b.billId },
					data: { remarks: b.remarks ?? null },
				}),
			),
		);

		res.status(200).json({ success: true, message: "Remarks updated" });
	} catch (error) {
		next(error);
	}
};

// ── Grades ───────────────────────────────────────────────────────────────────

// GET /medi-claim/grades, /medi-claim/guest/grades, /medi-claim/public/:token/grades
// Same list for the staff form, the retiree's portal and the emailed link.
export const listGradeEligibilities = async (
	_req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const rows = await prisma.gradeEligibility.findMany({
			orderBy: { grade: "asc" },
			select: { id: true, grade: true, annualCap: true },
		});
		res.status(200).json({
			success: true,
			data: rows.map((row) => ({
				value: row.id,
				label: row.grade,
				annualCap: row.annualCap === null ? null : Number(row.annualCap),
			})),
		});
	} catch (error) {
		next(error);
	}
};

// ── Retiree portal: start a new claim ────────────────────────────────────────
//
// HR initiates a retiree once for the year (the emailed link is their first
// claim). After that the retiree logs in and starts further claims themselves,
// as many as they like, until their limit for the year is used.

type GuestIdentity = { id: string; mobile: string | null; email: string | null };

const GUEST_CLAIM_SELECT = {
	initiatedById: true,
	grade: true,
	location: true,
	claimCover: true,
	spouseName: true,
	email: true,
} as const;

type GuestEnrollment = Prisma.MedicalInsuranceEnrollmentGetPayload<{
	include: { claims: { select: typeof GUEST_CLAIM_SELECT } };
}>;

/** A flat shape on purpose: unions on a boolean don't narrow without strictNullChecks. */
type GuestAssessment = {
	canCreate: boolean;
	reason: string | null;
	enrollment: GuestEnrollment;
	latest: GuestEnrollment["claims"][number];
	grade: string;
	eligibility: MedicalClaimEligibility;
};

/** Can this retiree start a claim now? Also gives the numbers the form needs. */
const assessGuestNewClaim = async (
	guest: GuestIdentity,
): Promise<GuestAssessment> => {
	const year = getCurrentFinancialYear();
	const enrollment = await prisma.medicalInsuranceEnrollment.findFirst({
		where: {
			financialYear: year,
			OR: [
				{ claims: { some: { guestId: guest.id } } },
				...(guest.mobile ? [{ mobile: guest.mobile }] : []),
			],
		},
		include: {
			claims: {
				orderBy: { created_at: "desc" },
				select: GUEST_CLAIM_SELECT,
			},
		},
	});

	const blocked = (reason: string) =>
		({ canCreate: false, reason }) as GuestAssessment;

	if (!enrollment) {
		return blocked(
			`You are not on the ${financialYearLabel(year)} medical enrollment list. Please contact HR.`,
		);
	}
	const latest = enrollment.claims[0];
	if (!latest) {
		return blocked(
			"HR has not started a medical claim for you this year yet. Please contact HR.",
		);
	}

	const grade =
		(await resolveGradeForTicketNumber(prisma, enrollment.ticketNumber)) ??
		latest.grade ??
		enrollment.grade ??
		null;
	if (!grade) {
		return blocked("Your grade is not available yet. Please contact HR.");
	}

	const eligibility = await computeMedicalClaimEligibility(prisma, grade, {
		guestId: guest.id,
		ticketNumber: enrollment.ticketNumber,
		enrollmentId: enrollment.id,
		referenceDate: new Date(),
	});
	if (!eligibility) {
		return blocked("No eligibility is set up for your grade. Please contact HR.");
	}

	const hospitalisationLeft = eligibility.hospitalisation?.availableAmount ?? 0;
	if (
		!eligibility.unlimited &&
		eligibility.availableAmount <= 0 &&
		hospitalisationLeft <= 0
	) {
		return blocked(
			`Your ${financialYearLabel(year)} limit is fully used, or held by claims that are still being processed.`,
		);
	}

	return { canCreate: true, reason: null, enrollment, latest, grade, eligibility };
};

// GET /medi-claim/guest/profile
export const getGuestClaimProfile = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const guest = req.guest!;
		const result = await assessGuestNewClaim(guest);
		const account = await getProfileForGuest(guest).catch(() => null);
		const profileComplete = !isProfileRequired() || Boolean(account?.isComplete);
		if (!result.canCreate) {
			res.status(200).json({
				success: true,
				data: { canCreate: false, reason: result.reason, profileComplete },
			});
			return;
		}
		if (!profileComplete) {
			res.status(200).json({
				success: true,
				data: {
					canCreate: false,
					profileComplete: false,
					reason:
						"Action required: please complete your profile under My Profile before starting a new claim.",
				},
			});
			return;
		}
		const { enrollment, latest, grade, eligibility } = result;
		const guestProfile = readStoredProfile(enrollment.meta);
		res.status(200).json({
			success: true,
			data: {
				canCreate: true,
				reason: null,
				employeeName: enrollment.employeeName,
				ticketNumber: enrollment.ticketNumber,
				grade,
				location: latest.location ?? enrollment.location,
				claimCover:
					latest.claimCover ?? (guestProfile.spouseCovered ? "BOTH" : "SELF"),
				spouseName: guestProfile.spouseName ?? latest.spouseName,
				mobile: guest.mobile,
				email: guest.email ?? latest.email,
				alreadySettled: eligibility.alreadySettled,
				eligibleAmount: eligibility.unlimited ? null : eligibility.eligibleAmount,
				liveEligibility: eligibility,
				unlimited: eligibility.unlimited,
				profileComplete: true,
				billDateWindow: getBillDateWindow(),
				pastClaims: await loadPastClaims({
					guestId: guest.id,
					ticketNumber: enrollment.ticketNumber,
					enrollmentId: enrollment.id,
				}),
			},
		});
	} catch (error) {
		next(error);
	}
};

// POST /medi-claim/guest/submit
// The retiree starts AND submits a new claim in one step; the workflow starts
// immediately, like the first claim from the emailed link.
export const createGuestMedicalClaim = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const guest = req.guest!;
		const {
			location,
			patientName,
			claimCover,
			spouseName,
			medicalAdvanceTaken,
			declarationAccepted,
			signatureName,
			signatureDate,
		} = req.body;
		const bills = req.body.bills ? JSON.parse(req.body.bills) : [];
		const files = (req.files as Express.Multer.File[]) ?? [];

		if (!declarationAccepted)
			throw new ApiError(400, "Declaration must be accepted before submitting");
		if (!Array.isArray(bills) || bills.length === 0) {
			throw new ApiError(400, "At least one claim head entry is required");
		}

		assertBillDatesAllowed(bills, new Date());
		await assertProfileCompleteForGuest(guest);

		const assessment = await assessGuestNewClaim(guest);
		if (!assessment.canCreate) {
			throw new ApiError(403, assessment.reason);
		}
		const { enrollment, latest, grade } = assessment;

		const result = await prisma.$transaction(async (tx) => {
			// Two claims sent at the same moment must not both pass the limit check.
			await lockEnrollment(tx, enrollment.id);
			await assertClaimMatchesEnrollment(tx, enrollment.id, claimCover, bills);

			const eligibility = await computeMedicalClaimEligibility(tx, grade, {
				guestId: guest.id,
				ticketNumber: enrollment.ticketNumber,
				enrollmentId: enrollment.id,
				referenceDate: new Date(),
			});
			if (!eligibility) {
				throw new ApiError(400, `No eligibility configured for grade "${grade}"`);
			}
			assertBillsWithinEligibility(bills, grade, eligibility);

			const created = await tx.medicalClaim.create({
				data: {
					workspaceId: enrollment.workspaceId,
					// The HR user who initiated this retiree owns the claim.
					initiatedById: latest.initiatedById,
					referenceNumber: generateMedicalClaimReferenceNumber(
						enrollment.employeeName,
					),
					guestId: guest.id,
					createdByGuest: true,
					enrollmentId: enrollment.id,
					employeeName: enrollment.employeeName,
					ticketNumber: enrollment.ticketNumber,
					mobile: guest.mobile,
					email: guest.email ?? latest.email,
					grade,
					location: location ?? latest.location ?? enrollment.location,
					patientName,
					claimCover,
					spouseName: spouseName ?? readStoredProfile(enrollment.meta).spouseName ?? null,
					medicalAdvanceTaken,
					...eligibilityColumns(eligibility),
					declarationAcceptedAt: new Date(),
					signatureName,
					signatureDate,
					submittedAt: new Date(),
					meta: mergeClaimMeta(null, {
						eligibilityYear: enrollment.financialYear,
					}) as Prisma.InputJsonValue,
					status: "IN_PROGRESS",
				},
			});

			const totalClaimed = await upsertMedicalClaimBills(
				tx,
				created.id,
				bills,
				files,
				{ requireAttachment: true },
			);
			const updated = await tx.medicalClaim.update({
				where: { id: created.id },
				data: { totalClaimed },
			});

			const app = await tx.app.findUnique({
				where: { key: APP_KEY },
				select: { id: true },
			});
			if (!app) throw new ApiError(404, `App "${APP_KEY}" not found`);

			const assigned = await assignWorkflow(tx, {
				subjectType: APP_KEY,
				subjectId: updated.id,
				workspaceId: updated.workspaceId,
				appId: app.id,
				userId: updated.initiatedById,
			});

			await tx.activityLog.create({
				data: {
					subjectType: APP_KEY,
					subjectId: updated.id,
					actorId: null,
					action: "MEDICAL_CLAIM_SUBMITTED",
				},
			});

			await notify({
				workspaceId: updated.workspaceId,
				recipientId: updated.initiatedById,
				type: "GENERIC",
				title: "Medical claim submitted",
				body: `${updated.employeeName ?? "The retiree"} has submitted another medical claim. It is now in the approval workflow.`,
			});

			return { updated, assigned };
		});

		if (result.assigned.stageOneId) {
			await notifyStageApprovers({
				workflowId: result.assigned.workflowInstance.id,
				subjectType: APP_KEY,
				subjectId: result.updated.id,
				appId: APP_KEY,
				stageId: result.assigned.stageOneId,
				approverIds: result.assigned.stageOneApproverIds,
			});
		}

		res.status(201).json({
			success: true,
			message: "Claim submitted successfully",
			data: result.updated,
		});
	} catch (error) {
		next(error);
	}
};

// ── Claim-level decision (Approver / TCS) ────────────────────────────────────

// POST /medi-claim/:id/decision
// Body: { action: "APPROVE" | "REJECT" | "CLARIFY", reason, lines: [{ billId,
//   decision: "APPROVED" | "REJECTED", approvedClaimAmount?, remarkCode?, remarks? }] }
// The reviewer's per-line approve / reject is kept on screen and sent ONCE,
// here, with the claim-level action. See mediclaim.review.ts.
export const decideMedicalClaimHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		if (!userId) throw new ApiError(401, "Unauthorized");
		const workspaceId = await resolveWorkspaceId(userId);
		const claim = await prisma.medicalClaim.findUnique({
			where: { id: req.params.id as string },
			select: { workspaceId: true },
		});
		if (!claim) throw new ApiError(404, "Medical claim not found");
		if (claim.workspaceId !== workspaceId) {
			throw new ApiError(403, "Medical claim does not belong to your workspace");
		}

		const action = String(req.body?.action ?? "").toUpperCase() as DecisionAction;
		const result = await decideMedicalClaim({
			claimId: req.params.id as string,
			userId,
			action,
			reason: String(req.body?.reason ?? ""),
			lines: (req.body?.lines ?? []) as DecisionLineInput[],
		});
		res.status(200).json({ success: true, message: result.message, data: result });
	} catch (error) {
		next(error);
	}
};

// ── Expedite (administrators) ────────────────────────────────────────────────

// POST /medi-claim/:id/remind — emails whoever the claim is waiting on.
export const remindMedicalClaimHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user?.id;
		if (!userId) throw new ApiError(401, "Unauthorized");
		const workspaceId = await resolveWorkspaceId(userId);
		const result = await sendExpediteReminder({
			claimId: req.params.id as string,
			userId,
			workspaceId,
		});
		res.status(200).json({ success: true, message: result.message, data: result });
	} catch (error) {
		next(error);
	}
};

// ── Retiree profile ──────────────────────────────────────────────────────────

// GET /medi-claim/public/:token/profile
export const getPublicClaimProfile = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { id } = req.medicalClaimAccessToken!.claim;
		res.status(200).json({ success: true, data: await getProfileForClaim(id) });
	} catch (error) {
		next(error);
	}
};

// PUT /medi-claim/public/:token/profile
export const savePublicClaimProfile = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const { id } = req.medicalClaimAccessToken!.claim;
		const profile = await saveProfileForClaim(id, req.body ?? {});
		res.status(200).json({ success: true, message: "Profile saved", data: profile });
	} catch (error) {
		next(error);
	}
};

// GET /medi-claim/guest/account
export const getGuestAccount = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		res.status(200).json({
			success: true,
			data: {
				...(await getProfileForGuest(req.guest!)),
				profileRequired: isProfileRequired(),
			},
		});
	} catch (error) {
		next(error);
	}
};

// PUT /medi-claim/guest/account
export const saveGuestAccount = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const profile = await saveProfileForGuest(req.guest!, req.body ?? {});
		res.status(200).json({ success: true, message: "Profile saved", data: profile });
	} catch (error) {
		next(error);
	}
};

// POST /medi-claim/guest/account/mobile/otp — OTP to the NEW mobile number
export const sendGuestMobileOtp = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		await sendMobileChangeOtp(req.guest!, req.body?.mobile);
		res
			.status(200)
			.json({ success: true, message: "OTP sent to the new mobile number" });
	} catch (error) {
		next(error);
	}
};

// PUT /medi-claim/guest/account/mobile — { mobile, otp }
export const changeGuestMobileHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const profile = await changeGuestMobile(
			req.guest!,
			req.body?.mobile,
			req.body?.otp,
		);
		res.status(200).json({
			success: true,
			message: "Mobile number updated. Use the new number to log in with OTP.",
			data: profile,
		});
	} catch (error) {
		next(error);
	}
};

// ── Access + escalation team ─────────────────────────────────────────────────

// Express middleware: Medical Claim administrators or escalation team members.
export const requireMedicalAdminOrEscalation = async (
	req: Request,
	_res: Response,
	next: NextFunction,
) => {
	try {
		if (!(await canOverseeClaims(req))) {
			throw new ApiError(
				403,
				"Only Medical Claim administrators and the escalation team can do this",
			);
		}
		next();
	} catch (error) {
		next(error);
	}
};

// GET /medi-claim/me/access — what the logged-in user can oversee.
export const getMyMedicalClaimAccess = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const isAdmin = isMedicalAdmin(req);
		const escalation = await isEscalation(req);
		res.status(200).json({
			success: true,
			data: {
				isAdmin,
				isEscalation: escalation,
				canViewAllClaims: isAdmin || escalation,
				canRemind: isAdmin || escalation,
				canManageEscalationTeam: isAdmin,
			},
		});
	} catch (error) {
		next(error);
	}
};

// GET /medi-claim/settings/escalation-team (administrators)
export const getEscalationTeamHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const workspaceId = await resolveWorkspaceId(req.user!.id);
		const [team, history] = await Promise.all([
			loadEscalationTeam(workspaceId),
			loadEscalationHistory(workspaceId),
		]);
		res.status(200).json({ success: true, data: { ...team, history } });
	} catch (error) {
		next(error);
	}
};

// PUT /medi-claim/settings/escalation-team (administrators)
// Body: { userIds: string[], extraEmails: string[] } — replaces the team.
export const saveEscalationTeamHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const userId = req.user!.id;
		const workspaceId = await resolveWorkspaceId(userId);
		const team = await saveEscalationTeam({
			workspaceId,
			actorId: userId,
			userIds: req.body?.userIds,
			extraEmails: req.body?.extraEmails,
		});
		const history = await loadEscalationHistory(workspaceId);
		res.status(200).json({
			success: true,
			message: "Escalation team saved.",
			data: { ...team, history },
		});
	} catch (error) {
		next(error);
	}
};

// GET /medi-claim/settings/escalation-team/candidates?search= (administrators)
export const escalationCandidatesHandler = async (
	req: Request,
	res: Response,
	next: NextFunction,
) => {
	try {
		const workspaceId = await resolveWorkspaceId(req.user!.id);
		const search = String(req.query.search ?? "").slice(0, 100);
		const users = await listEscalationCandidates(workspaceId, search);
		res.status(200).json({ success: true, data: users });
	} catch (error) {
		next(error);
	}
};
