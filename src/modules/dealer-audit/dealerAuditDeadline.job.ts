// Dealer Audit: notifications and the daily deadline job.
//
// Rules (agreed 2026-12-14):
//   1. Dealer has not submitted by the quarter's cut-off (23:59:59 IST on the
//      last day) -> audit closes with score 0, grade Poor. The job runs at
//      00:05 IST the next day.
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
	gradeFor,
	resolveGradeBands,
} from "./dealerAuditSchedule";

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

	const grade = gradeFor(finalScore, audit.template.gradeBands);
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
	const cutOff = quarter ? cutOffTimes(quarter) : null;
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
		// Not submitted by the cut-off: the audit closes with score 0 (grade Poor).
		const zeroAt = cutOff?.zeroScoreAt ?? audit.dueAt;
		if (!zeroAt) return "skipped" as const;
		if (zeroAt <= now) {
			if (!(await close(audit, "ZERO"))) return "skipped" as const;
			await notifyDealer(
				audit.id,
				"Audit closed",
				"It was not submitted by the due date, so the score is 0 and the grade is Poor.",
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
