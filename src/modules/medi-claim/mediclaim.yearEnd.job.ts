import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import { addMailJob } from "@mail/mail.service";
import { notify } from "@notifications/notification.services";
import { issueAccessToken } from "@shared/services/accessToken.services";
import type { Prisma } from "../../prisma/generated/prisma/client";
// Same value as APP_KEY in mediclaim.routes.ts; not imported so the worker process
// does not load the Express routes.
const APP_KEY = "MEDICAL_CLAIM";
import { getFinancialYearBounds } from "./mediclaim.sublimits";
import {
	dueReminder,
	getYearEndState,
	mergeClaimMeta,
	readClaimMeta,
} from "./mediclaim.yearEnd";
import { staleInitiatedWhere } from "./mediclaim.yearEnd.service";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.yearEnd.job.ts
//
// Daily job (09:00 IST, see mediclaimYearEnd.queue.ts).
//
//   1. Claims started but never submitted, whose year has ended, become EXPIRED.
//      The HR user who started them and the app administrators are told.
//   2. In the last 15 days of the year, on the 15 / 7 / 3 / 1-day marks:
//        - the retiree is emailed their claim link,
//        - the HR user who started the claim gets an in-app notice and an email,
//        - the app administrators get an in-app notice on the first and last mark.
//      Which marks were sent is kept in claim.meta.yearEndReminders, so running
//      the job twice, or after downtime, never repeats an email.
// ─────────────────────────────────────────────────────────────────────────────

const ENROLLMENT_LINK = "/medi-claim/enrollment";
const ADMIN_NOTICE_DAYS = [15, 1];

const formatDay = (ymd: string): string =>
	new Date(`${ymd}T00:00:00Z`).toLocaleDateString("en-IN", {
		day: "numeric",
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	});

const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? "" : "s"}`;

type Notice = {
	workspaceId: string;
	recipientId: string;
	recipientEmail?: string | null;
	title: string;
	message: string;
};

/** In-app notice plus (when there is an address) an email. Never throws. */
async function sendNotice(notice: Notice): Promise<void> {
	try {
		await notify({
			workspaceId: notice.workspaceId,
			recipientId: notice.recipientId,
			type: "GENERIC",
			title: notice.title,
			body: notice.message,
			link: ENROLLMENT_LINK,
			metadata: { appKey: APP_KEY },
		});
		if (notice.recipientEmail) {
			await addMailJob({
				to: notice.recipientEmail,
				subject: notice.title,
				templateName: "medi-claim-year-end",
				templateData: {
					title: notice.title,
					greeting: "Dear Sir/Madam,",
					message: notice.message,
					note: "Open Retiree Enrollment to see who has not submitted.",
					ctaLabel: "Open Retiree Enrollment",
					ctaUrl: `${process.env.FRONTEND_URL ?? ""}${ENROLLMENT_LINK}`,
				},
			});
		}
	} catch (error) {
		logger.error(
			`[MedicalYearEnd] Could not notify ${notice.recipientId}: ${(error as Error).message}`,
		);
	}
}

async function adminsOf(workspaceId: string) {
	const rows = await prisma.appAdministrator.findMany({
		where: { workspaceId, app: { key: APP_KEY } },
		select: { userId: true },
	});
	return rows.map((row) => row.userId);
}

type Counter = Map<string, { workspaceId: string; email: string | null; count: number }>;

function bump(counter: Counter, userId: string, workspaceId: string, email: string | null) {
	const entry = counter.get(userId) ?? { workspaceId, email, count: 0 };
	entry.count += 1;
	counter.set(userId, entry);
}

// ── 1. Expiry ────────────────────────────────────────────────────────────────

export async function expireAndNotify(now: Date): Promise<number> {
	const stale = await prisma.medicalClaim.findMany({
		where: staleInitiatedWhere(now),
		select: {
			id: true,
			workspaceId: true,
			initiatedById: true,
			initiatedBy: { select: { email: true } },
		},
	});
	if (stale.length === 0) return 0;

	// The status check guards a retiree who submitted a moment ago.
	await prisma.medicalClaim.updateMany({
		where: { id: { in: stale.map((claim) => claim.id) }, status: "AWAITING_EX_EMPLOYEE" },
		data: { status: "EXPIRED" },
	});

	const byInitiator: Counter = new Map();
	const byWorkspace = new Map<string, number>();
	for (const claim of stale) {
		bump(byInitiator, claim.initiatedById, claim.workspaceId, claim.initiatedBy?.email ?? null);
		byWorkspace.set(claim.workspaceId, (byWorkspace.get(claim.workspaceId) ?? 0) + 1);
	}

	for (const [userId, entry] of byInitiator) {
		await sendNotice({
			workspaceId: entry.workspaceId,
			recipientId: userId,
			recipientEmail: entry.email,
			title: "Medical claims expired",
			message: `${plural(entry.count, "medical claim")} you started ${entry.count === 1 ? "was" : "were"} not submitted before the financial year ended and ${entry.count === 1 ? "has" : "have"} expired. Start ${entry.count === 1 ? "it" : "them"} again from the new year's list.`,
		});
	}
	for (const [workspaceId, count] of byWorkspace) {
		for (const adminId of await adminsOf(workspaceId)) {
			if (byInitiator.has(adminId)) continue; // already told above
			await sendNotice({
				workspaceId,
				recipientId: adminId,
				title: "Medical claims expired",
				message: `${plural(count, "medical claim")} expired because the financial year ended before the retiree submitted.`,
			});
		}
	}
	return stale.length;
}

// ── 2. Reminders ─────────────────────────────────────────────────────────────

export async function sendYearEndReminders(now: Date): Promise<number> {
	const state = getYearEndState(now);
	if (!state.warning) return 0;

	const { start } = getFinancialYearBounds(now);
	const claims = await prisma.medicalClaim.findMany({
		where: {
			status: "AWAITING_EX_EMPLOYEE",
			OR: [
				{ enrollment: { is: { financialYear: state.financialYear } } },
				{ enrollmentId: null, created_at: { gte: start } },
			],
		},
		select: {
			id: true,
			workspaceId: true,
			email: true,
			employeeName: true,
			referenceNumber: true,
			meta: true,
			initiatedById: true,
			initiatedBy: { select: { email: true } },
		},
	});

	const lastDay = formatDay(state.lastDay);
	const when =
		state.daysLeft === 1
			? "today is the last day"
			: `${plural(state.daysLeft, "day")} left`;

	const byInitiator: Counter = new Map();
	const adminWorkspaces = new Map<string, number>();
	let sent = 0;

	for (const claim of claims) {
		try {
			const meta = readClaimMeta(claim.meta);
			const { send, mark } = dueReminder(state.daysLeft, meta.yearEndReminders ?? []);
			if (send === null) continue;

			if (claim.email) {
				const tokenRecord = await issueAccessToken(APP_KEY, claim.id);
				await addMailJob({
					to: claim.email,
					subject: `Medical claim ${claim.referenceNumber}: submit before ${lastDay}`,
					templateName: "medi-claim-year-end",
					templateData: {
						title: "Submit your medical claim before the year ends",
						greeting: `Dear ${claim.employeeName || "Sir/Madam"},`,
						message: `Your medical reimbursement claim has not been submitted yet. The financial year ${state.financialYearLabel} ends on ${lastDay} (${when}). A claim that is not submitted by then expires, and HR will have to start a new one. A claim submitted before the year ends counts in ${state.financialYearLabel}, even if it is approved later.`,
						claimReference: claim.referenceNumber,
						statusLabel: "Not submitted",
						note: `Submit by ${lastDay}. After the year ends this link stops working.`,
						ctaLabel: "Complete Medical Claim Form",
						ctaUrl: `${process.env.FRONTEND_URL}/medical-claim-form/${tokenRecord.token}`,
					},
				});
			}

			await prisma.medicalClaim.update({
				where: { id: claim.id },
				data: {
					meta: mergeClaimMeta(claim.meta, {
						yearEndReminders: [...(meta.yearEndReminders ?? []), ...mark],
					}) as Prisma.InputJsonValue,
				},
			});
			sent += 1;

			bump(byInitiator, claim.initiatedById, claim.workspaceId, claim.initiatedBy?.email ?? null);
			if (ADMIN_NOTICE_DAYS.includes(send)) {
				adminWorkspaces.set(claim.workspaceId, (adminWorkspaces.get(claim.workspaceId) ?? 0) + 1);
			}
		} catch (error) {
			logger.error(
				`[MedicalYearEnd] Reminder failed for claim ${claim.id}: ${(error as Error).message}`,
			);
		}
	}

	for (const [userId, entry] of byInitiator) {
		await sendNotice({
			workspaceId: entry.workspaceId,
			recipientId: userId,
			recipientEmail: entry.email,
			title: "Medical claims waiting for retirees",
			message: `${plural(entry.count, "retiree")} you started a medical claim for ${entry.count === 1 ? "has" : "have"} not submitted yet, and ${state.financialYearLabel} ends on ${lastDay} (${when}). We emailed ${entry.count === 1 ? "them" : "each"} a reminder. Claims not submitted by then expire.`,
		});
	}
	for (const [workspaceId, count] of adminWorkspaces) {
		for (const adminId of await adminsOf(workspaceId)) {
			if (byInitiator.has(adminId)) continue; // already told above
			await sendNotice({
				workspaceId,
				recipientId: adminId,
				title: "Medical claims waiting for retirees",
				message: `${plural(count, "medical claim")} still ${count === 1 ? "waits" : "wait"} for the retiree, and ${state.financialYearLabel} ends on ${lastDay} (${when}). Reminders were emailed.`,
			});
		}
	}
	return sent;
}

export async function runMedicalYearEndJob(now: Date = new Date()) {
	const expired = await expireAndNotify(now);
	const reminded = await sendYearEndReminders(now);
	logger.info(`[MedicalYearEnd] ${expired} claims expired, ${reminded} reminders sent`);
	return { expired, reminded };
}
