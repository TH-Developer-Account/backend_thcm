// Dealer Audit: notifications and the daily deadline job.
//
// Rules (agreed 2026-12-14, updated 2026-12-18):
//   1. Dealer has not submitted by the audit's due date (23:59:59 IST) -> the
//      dealer's score is set to 0 and the audit goes to the reviewer, who still
//      has to review it. The job runs at 00:05 IST the next day.
//   1b. Reviewer has not finished DEALER_AUDIT_CONFIG.reviewerSlaDays after the
//      dealer submitted -> one escalation mail to the reviewer, manager in CC.
//   2. Reviewer has not finished by the review date -> dealer's score is final.
//      The review date is the quarter's cut-off, but never less than 7 days
//      after the dealer submitted.
//   3. Dealer has not answered a clarification -> reviewer's score is final.
//
// Reminders:
//   - Dealer self-assessment and reviewer review: on the dates from
//     dealerAuditSchedule (monthly on the 1st, Mondays in the last month,
//     daily in the last 7 days). At most one reminder per audit per day.
//   - Clarification: 7, 3 and 1 days before its deadline (unchanged).
//   - Audits with no recognisable quarter fall back to the 7/3/1 countdown.
//
// Scores are whole numbers only. A non-integer total fails that audit's job
// run and is reported, rather than being saved.

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import { addMailJob } from "@kernel/mail/mail.service";
import { notify } from "@notifications/notification.services";
import { runBatchJob } from "@shared/jobs/batchRunner";
import { Prisma } from "../../prisma/generated/prisma/client";
import { AUDIT_STATUS, AuditStatus } from "./dealerAuditCycle.service";
import {
	type AuditQuarter,
	assertWholeScore,
	cutOffTimes,
	indiaDateOf,
	quarterFromCycle,
	quarterFromLabel,
	reminderSchedule,
	addWorkingDays,
	workingDaysUntil,
	gradeForTotal,
	resolveGradeBands,
	zeroScoreAtFor,
} from "./dealerAuditSchedule";
import { DEALER_AUDIT_CONFIG } from "./dealerAuditConfig";

const DAY = 86_400_000;
// Clarifications and quarters without a known window use this countdown.
// Reminder days are working days before the deadline (weekdays, no holidays).
const REMIND_DAYS = [7, 3, 1];
const MIN_REVIEW_DAYS = 7;

// ─────────────────────────────────────────────
// Notifications (in-app + email). Never fail the caller.
// ─────────────────────────────────────────────

// Must match the frontend route (DEALER_AUDIT_ROUTES.audits.detail).
export const auditLink = (auditId: string) => `/audit/dealer/audits/${auditId}`;

// Audit status as shown to people in emails. EXPIRED is the state an audit reaches
// when it is not submitted by the cut-off (score 0, grade Poor).
const STATUS_LABELS: Record<string, string> = {
	DRAFT: "Not started",
	IN_PROGRESS: "In progress",
	SUBMITTED: "Submitted",
	UNDER_REVIEW: "Under review",
	CLARIFICATION_REQUIRED: "Clarification required",
	RECTIFICATION_IN_PROGRESS: "Rectification in progress",
	RESUBMITTED: "Resubmitted",
	PENDING_APPROVAL: "Awaiting approval",
	APPROVED: "Approved",
	IMPROVEMENT_REQUIRED: "Improvement required",
	CLOSED: "Closed",
	REJECTED: "Rejected",
	EXPIRED: "Expired",
	CANCELLED: "Cancelled",
};

async function send(
	auditId: string,
	audience: "DEALER" | "REVIEWER",
	title: string,
	message: string,
) {
	try {
		const audit = await prisma.dealerAuditInstance.findUnique({
			where: { id: auditId },
			select: {
				workspaceId: true,
				periodLabel: true,
				status: true,
				template: { select: { name: true } },
				reviewer: { select: { id: true, email: true } },
				businessPartner: {
					select: {
						bpName: true,
						users: {
							where: { isDefaultContact: true, is_active: true },
							select: { id: true, email: true },
							take: 1,
						},
					},
				},
			},
		});
		const recipient =
			audience === "DEALER"
				? audit?.businessPartner.users[0]
				: audit?.reviewer;
		if (!audit || !recipient) return;

		const auditName = audit.template?.name ?? "Dealer Audit";
		const statusLabel = STATUS_LABELS[audit.status] ?? audit.status;
		const label = `${auditName} — ${audit.businessPartner.bpName} (${audit.periodLabel})`;
		const link = auditLink(auditId);
		await notify({
			workspaceId: audit.workspaceId,
			recipientId: recipient.id,
			type: "GENERIC",
			title,
			body: `${label}: ${message}`,
			link,
			metadata: { appKey: "DEALER_AUDIT", subjectId: auditId },
		});
		if (recipient.email) {
			await addMailJob({
				to: recipient.email,
				subject: `${title} - ${label}`,
				templateName: "dealer-audit-notice",
				templateData: {
					title,
					message,
					subjectLabel: label,
					auditName,
					statusLabel,
					dashboardUrl: `${process.env.FRONTEND_URL ?? ""}${link}`,
				},
			});
		}
	} catch (error) {
		logger.error(
			`[DealerAudit] Could not notify ${audience} for ${auditId}: ${(error as Error).message}`,
		);
	}
}

export const notifyDealer = (auditId: string, title: string, message: string) =>
	send(auditId, "DEALER", title, message);

export const notifyReviewer = (
	auditId: string,
	title: string,
	message: string,
) => send(auditId, "REVIEWER", title, message);

// ─────────────────────────────────────────────
// Dates (India time)
// ─────────────────────────────────────────────

const indiaDate = (date: Date) => indiaDateOf(date);

// Quarter for an audit: from its cycle when it has one, else from its
// "YYYY-Qn" period label. Null when neither fits the current windows.
function quarterForAudit(audit: JobAudit): AuditQuarter | null {
	return (
		quarterFromCycle(audit.cycle?.periodYear ?? null, audit.cycle?.periodQuarter ?? null) ??
		quarterFromLabel(audit.periodLabel)
	);
}

// ─────────────────────────────────────────────
// Closing
// ─────────────────────────────────────────────

const JOB_INCLUDE = {
	cycle: { select: { periodYear: true, periodQuarter: true } },
	template: { include: { items: true } },
	responses: { orderBy: { iteration: "asc" as const } },
} satisfies Prisma.DealerAuditInstanceInclude;

type JobAudit = Prisma.DealerAuditInstanceGetPayload<{
	include: typeof JOB_INCLUDE;
}>;

async function close(
	audit: JobAudit,
	source: "ZERO" | "DEALER" | "REVIEWER",
) {
	// Ordered by iteration, so the last row per item wins.
	const latest = new Map(audit.responses.map((r) => [r.itemId, r]));
	let finalScore = 0;
	let maxScore = 0;
	for (const item of audit.template.items) {
		if (!item.requiresScore) continue;
		maxScore += item.maxScore ?? 0;
		const response = latest.get(item.id);
		if (source === "ZERO" || !response) continue;
		// A dealer who answered a clarification has no reviewer score on the new
		// round yet, so their own score stands for that item.
		if (source === "REVIEWER" && response.isNotApplicable) continue;
		finalScore +=
			source === "DEALER"
				? (response.dealerScore ?? 0)
				: (response.reviewerScore ?? response.dealerScore ?? 0);
	}

	// Whole numbers only. Throws, so the batch run reports this audit as failed.
	assertWholeScore(finalScore);

	const grade = gradeForTotal(finalScore, maxScore, audit.template.gradeBands);
	const gradeBands = resolveGradeBands(audit.template.gradeBands);
	const action =
		source === "ZERO" ? "DEALER_AUDIT_EXPIRED" : "DEALER_AUDIT_AUTO_FINALIZED";
	const now = new Date();

	return prisma.$transaction(async (tx) => {
		const moved = await tx.dealerAuditInstance.updateMany({
			where: { id: audit.id, status: audit.status },
			data: {
				status: AUDIT_STATUS.CLOSED,
				finalScore,
				maxScore,
				grade,
				closedAt: now,
				clarificationDueAt: null,
				// escalatedAt marks "dealer's score was taken automatically".
				escalatedAt: source === "DEALER" ? now : null,
			},
		});
		if (moved.count !== 1) return false;
		await tx.activityLog.create({
			data: {
				action,
				subjectType: "DEALER_AUDIT_INSTANCE",
				subjectId: audit.id,
				metadata: { source, finalScore, maxScore, grade, gradeBands },
			},
		});
		return true;
	});
}

// Dealer missed the due date: every score is set to 0 and the audit goes to the
// reviewer. Items the dealer never opened get a placeholder row with no author,
// so an admin extending the due date can tell them apart and remove them.
async function expireForReview(audit: JobAudit) {
	const have = new Set(audit.responses.map((r) => r.itemId));
	const missing = audit.template.items.filter((item) => !have.has(item.id));
	const now = new Date();
	return prisma.$transaction(async (tx) => {
		const moved = await tx.dealerAuditInstance.updateMany({
			where: { id: audit.id, status: audit.status },
			data: {
				status: AUDIT_STATUS.SUBMITTED,
				submittedAt: now,
				lastReminderAt: null,
			},
		});
		if (moved.count !== 1) return false;
		await tx.auditItemResponse.updateMany({
			where: { auditInstanceId: audit.id, dealerScore: { not: null } },
			data: { dealerScore: 0 },
		});
		if (missing.length) {
			await tx.auditItemResponse.createMany({
				data: missing.map((item) => ({
					auditInstanceId: audit.id,
					itemId: item.id,
					iteration: 1,
					dealerScore: item.requiresScore ? 0 : null,
				})),
			});
		}
		await tx.activityLog.create({
			data: {
				action: "DEALER_AUDIT_EXPIRED",
				subjectType: "DEALER_AUDIT_INSTANCE",
				subjectId: audit.id,
				metadata: { source: "ZERO", finalScore: 0 },
			},
		});
		return true;
	});
}

// Managers to copy on a reviewer escalation: the stage 1 approvers of the
// workflow template the reviewer is on. No schema is involved.
async function reviewerManagerEmails(audit: JobAudit): Promise<string[]> {
	// The configured manager comes first; the workflow approver is the fallback.
	if (DEALER_AUDIT_CONFIG.reviewerManagerEmails.length) {
		return [...DEALER_AUDIT_CONFIG.reviewerManagerEmails];
	}
	if (!audit.reviewerId) return [];
	const app = await prisma.app.findUnique({ where: { key: "DEALER_AUDIT" } });
	if (!app) return [];
	const template = await prisma.workflowTemplate.findFirst({
		where: {
			workspaceId: audit.workspaceId,
			appId: app.id,
			isActive: true,
			isReusable: true,
			workFlowUsers: { some: { userId: audit.reviewerId } },
		},
		orderBy: { created_at: "desc" },
		select: {
			stages: {
				where: { stageOrder: 1 },
				select: { approvers: { select: { userId: true } } },
			},
		},
	});
	const ids = (template?.stages ?? []).flatMap((stage) =>
		stage.approvers.map((a) => a.userId),
	);
	if (!ids.length) return [];
	const users = await prisma.user.findMany({
		where: { id: { in: ids } },
		select: { email: true },
	});
	return users.map((u) => u.email).filter((e): e is string => !!e);
}

// One escalation per audit, once the reviewer SLA has passed with no review.
async function escalateReview(audit: JobAudit, now: Date) {
	if (!audit.submittedAt) return false;
	const slaEnd =
		audit.submittedAt.getTime() +
		DEALER_AUDIT_CONFIG.reviewerSlaDays * DAY;
	if (now.getTime() <= slaEnd) return false;
	const already = await prisma.activityLog.count({
		where: {
			subjectType: "DEALER_AUDIT_INSTANCE",
			subjectId: audit.id,
			action: "DEALER_AUDIT_REVIEW_ESCALATED",
		},
	});
	if (already) return false;

	const full = await prisma.dealerAuditInstance.findUnique({
		where: { id: audit.id },
		select: {
			periodLabel: true,
			status: true,
			template: { select: { name: true } },
			reviewer: { select: { id: true, email: true } },
			businessPartner: { select: { bpName: true } },
		},
	});
	if (!full?.reviewer) return false;
	const cc = await reviewerManagerEmails(audit);
	const auditName = full.template?.name ?? "Dealer Audit";
	const label = `${auditName} — ${full.businessPartner.bpName} (${full.periodLabel})`;
	const link = auditLink(audit.id);
	const title = "Review overdue: escalation";
	const message = `This audit was submitted on ${indiaDate(audit.submittedAt)} and has not been reviewed within ${DEALER_AUDIT_CONFIG.reviewerSlaDays} days. Please complete the review.`;
	await notify({
		workspaceId: audit.workspaceId,
		recipientId: full.reviewer.id,
		type: "GENERIC",
		title,
		body: `${label}: ${message}`,
		link,
		metadata: { appKey: "DEALER_AUDIT", subjectId: audit.id },
	});
	if (full.reviewer.email) {
		await addMailJob({
			to: full.reviewer.email,
			...(cc.length ? { cc } : {}),
			subject: `${title} - ${label}`,
			templateName: "dealer-audit-notice",
			templateData: {
				title,
				message,
				subjectLabel: label,
				auditName,
				statusLabel: STATUS_LABELS[full.status] ?? full.status,
				dashboardUrl: `${process.env.FRONTEND_URL ?? ""}${link}`,
			},
		});
	}
	await prisma.activityLog.create({
		data: {
			action: "DEALER_AUDIT_REVIEW_ESCALATED",
			subjectType: "DEALER_AUDIT_INSTANCE",
			subjectId: audit.id,
			metadata: { cc, slaDays: DEALER_AUDIT_CONFIG.reviewerSlaDays },
		},
	});
	return true;
}

// Sends at most one reminder per audit per day, and only when `isDue`.
async function remind(
	audit: JobAudit,
	audience: "DEALER" | "REVIEWER",
	now: Date,
	isDue: boolean,
	message: string,
	due: Date | string,
) {
	if (!isDue) return false;
	if (audit.lastReminderAt && indiaDate(audit.lastReminderAt) === indiaDate(now))
		return false;
	const dueText = typeof due === "string" ? due : indiaDate(due);
	await send(
		audit.id,
		audience,
		"Dealer Audit reminder",
		`${message} Due: ${dueText}.`,
	);
	await prisma.dealerAuditInstance.update({
		where: { id: audit.id },
		data: { lastReminderAt: now },
	});
	return true;
}

// 7, 3 and 1 days before a deadline, or once if the deadline has passed with
// no earlier reminder. Used for clarifications and for quarters without a window.
const countdownDue = (audit: JobAudit, deadline: Date, now: Date) => {
	const left = workingDaysUntil(deadline, now);
	return REMIND_DAYS.includes(left) || (left <= 0 && !audit.lastReminderAt);
};

const WITH_DEALER: AuditStatus[] = [
	AUDIT_STATUS.DRAFT,
	AUDIT_STATUS.IN_PROGRESS,
];
const WITH_REVIEWER: AuditStatus[] = [
	AUDIT_STATUS.SUBMITTED,
	AUDIT_STATUS.UNDER_REVIEW,
	AUDIT_STATUS.RESUBMITTED,
];

async function processAudit(audit: JobAudit, now: Date) {
	const status = audit.status as AuditStatus;
	const quarter = quarterForAudit(audit);
	const cutOff = quarter
		? cutOffTimes(quarter, DEALER_AUDIT_CONFIG.dueDaysBeforeQuarterEnd)
		: null;
	// Reminder days for this audit, from the day it was assigned.
	const reminderDays = quarter
		? new Set(
				reminderSchedule(indiaDate(audit.createdAt ?? now), quarter).map(
					(r) => r.date,
				),
			)
		: null;
	const todayIsReminderDay = !!reminderDays?.has(indiaDate(now));

	if (WITH_DEALER.includes(status)) {
		// Not submitted by the due date: score 0, and the reviewer takes it from here.
		// The audit's own due date wins (an admin may have moved it); the quarter's
		// cut-off is only the fallback.
		const zeroAt = audit.dueAt
			? zeroScoreAtFor(audit.dueAt)
			: (cutOff?.zeroScoreAt ?? null);
		if (!zeroAt) return "skipped" as const;
		if (zeroAt <= now) {
			if (!(await expireForReview(audit))) return "skipped" as const;
			await notifyReviewer(
				audit.id,
				"Audit overdue: score 0",
				"The dealer did not submit by the due date, so the score is 0. Please review it.",
			);
			await notifyDealer(
				audit.id,
				"Audit not submitted",
				"It was not submitted by the due date, so the score is 0. A reviewer will review it.",
			);
			return "created" as const;
		}
		await remind(
			audit,
			"DEALER",
			now,
			reminderDays ? todayIsReminderDay : countdownDue(audit, zeroAt, now),
			"Submit your self-assessment, or the audit will score 0.",
			quarter ? quarter.endDate : zeroAt,
		);
		return "skipped" as const;
	}

	if (status === AUDIT_STATUS.CLARIFICATION_REQUIRED) {
		if (!audit.clarificationDueAt) return "skipped" as const;
		if (audit.clarificationDueAt < now) {
			if (!(await close(audit, "REVIEWER"))) return "skipped" as const;
			await notifyDealer(
				audit.id,
				"Audit closed",
				"The clarification was not answered in time, so the reviewer's score is final.",
			);
			return "created" as const;
		}
		await remind(
			audit,
			"DEALER",
			now,
			countdownDue(audit, audit.clarificationDueAt, now),
			"Answer the clarification, or the reviewer's score becomes final.",
			audit.clarificationDueAt,
		);
		return "skipped" as const;
	}

	// Review deadline: the quarter's cut-off, but never less than 7 days after
	// the dealer submitted.
	const minimum = addWorkingDays(
		audit.submittedAt ?? audit.updatedAt,
		MIN_REVIEW_DAYS,
	);
	const end = cutOff?.dueAt ?? audit.dueAt;
	const deadline = end && end > minimum ? end : minimum;
	// The reviewer has submitted at least once (waiting to be sent for approval,
	// or returned by an approver): the review was done, so it is only chased.
	const reviewed = await prisma.activityLog.count({
		where: {
			subjectType: "DEALER_AUDIT_INSTANCE",
			subjectId: audit.id,
			action: "DEALER_AUDIT_REVIEW_SUBMITTED",
		},
	});
	if (reviewed) {
		await remind(
			audit,
			"REVIEWER",
			now,
			countdownDue(audit, deadline, now),
			"Finish your review and send the audit for approval.",
			quarter ? quarter.endDate : deadline,
		);
		return "skipped" as const;
	}
	await escalateReview(audit, now);
	const warned =
		!!audit.lastReminderAt &&
		indiaDate(audit.lastReminderAt) < indiaDate(now);

	if (deadline < now && warned) {
		if (!(await close(audit, "DEALER"))) return "skipped" as const;
		const message =
			"The review was not completed in time, so the dealer's score is final.";
		await notifyReviewer(audit.id, "Audit auto-finalised", message);
		await notifyDealer(audit.id, "Audit closed", message);
		return "created" as const;
	}
	await remind(
		audit,
		"REVIEWER",
		now,
		countdownDue(audit, deadline, now),
		"Complete your review, or the dealer's score becomes final.",
		quarter ? quarter.endDate : deadline,
	);
	return "skipped" as const;
}

export async function runDealerAuditDeadlines(now = new Date()) {
	const audits = await prisma.dealerAuditInstance.findMany({
		where: {
			status: {
				in: [
					...WITH_DEALER,
					...WITH_REVIEWER,
					AUDIT_STATUS.CLARIFICATION_REQUIRED,
				],
			},
		},
		include: JOB_INCLUDE,
	});
	const summary = await runBatchJob(
		audits,
		(audit) => audit.id,
		(audit) => processAudit(audit, now),
	);
	logger.info(
		`Dealer audit deadlines: ${summary.succeeded} closed, ${summary.failed} failed of ${summary.attempted}`,
		summary.failed ? { failures: summary.failures } : undefined,
	);
	return summary;
}
