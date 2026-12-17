import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
import logger from "@shared/utils/logger";
import { notify } from "@notifications/notification.services";
import { issueAccessToken } from "@shared/services/accessToken.services";
import { sendWorkflowMail } from "@mail/workFlowEmail.services";
import type { Prisma } from "../../prisma/generated/prisma/client";
import {
	APPROVAL_SLA_WORKING_DAYS,
	CLAIM_STATUS,
	IN_REVIEW_STATUSES,
	MEDICAL_ACTIONS,
	claimStatusLabel,
	getReminderCooldownMinutes,
} from "./mediclaim.constants";
import { computeStageSla } from "./mediclaim.sla";
import {
	formatIstDateTime,
	frontendUrl,
	sendMedicalNotice,
} from "./mediclaim.notice";
import { getEscalationMemberIds, getEscalationRecipients } from "./mediclaim.escalationTeam";
import { mergeClaimMeta, readClaimMeta } from "./mediclaim.yearEnd";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.reminders.ts
//
// 1. Expedite (manual): an administrator presses "Send reminder" on a claim.
//    Whoever the claim is waiting on gets an email (and an in-app notice for
//    staff):
//      with an approver (Approver / TCS)   → the pending approvers
//      awaiting the retiree's first submit → the retiree, with a fresh link
//      clarification requested             → the retiree
//    One reminder per claim per MEDICLAIM_REMINDER_COOLDOWN_MINUTES (120).
//
// 2. SLA escalation (automatic, hourly job): an approval stage still pending
//    after 3 working days is escalated ONCE per stage by email to
//    MEDICLAIM_ESCALATION_EMAILS (Vijay Sir / Appaiah Sir), CC the pending
//    approvers and the HR initiator. StageInstance.escalatedTo records it, so
//    a stage is never escalated twice; the next stage gets its own clock.
// ─────────────────────────────────────────────────────────────────────────────

// Same value as APP_KEY in mediclaim.routes.ts; not imported so the worker
// process does not load the Express routes.
const APP_KEY = "MEDICAL_CLAIM" as const;

const claimLink = (claimId: string) => `/medi-claim/${claimId}/view`;

type PendingApprover = { id: string; name: string; email: string | null };

async function currentStageOf(claimId: string) {
	const workflow = await prisma.workflowInstance.findFirst({
		where: { subjectType: APP_KEY, subjectId: claimId, isActive: true },
		orderBy: { created_at: "desc" },
		select: {
			currentStage: true,
			status: true,
			stages: {
				where: { isCurrentIteration: true, status: "IN_PROGRESS" },
				select: {
					id: true,
					stageOrder: true,
					stageName: true,
					startedAt: true,
					approvals: {
						where: { status: "PENDING" },
						select: {
							approver: {
								select: { id: true, first_name: true, last_name: true, email: true },
							},
						},
					},
				},
			},
		},
	});
	if (!workflow || workflow.status !== "IN_PROGRESS") return null;
	const stage = workflow.stages.find((item) => item.stageOrder === workflow.currentStage);
	if (!stage) return null;
	const approvers: PendingApprover[] = stage.approvals.map(({ approver }) => ({
		id: approver.id,
		name: `${approver.first_name} ${approver.last_name}`.trim(),
		email: approver.email,
	}));
	return { stage, approvers };
}

// ── 1. Expedite ──────────────────────────────────────────────────────────────

export type ReminderResult = {
	message: string;
	recipients: string[];
	lastReminderAt: string;
};

export async function sendExpediteReminder(params: {
	claimId: string;
	userId: string;
	workspaceId: string;
	now?: Date;
}): Promise<ReminderResult> {
	const now = params.now ?? new Date();
	const claim = await prisma.medicalClaim.findUnique({
		where: { id: params.claimId },
		select: {
			id: true,
			workspaceId: true,
			status: true,
			referenceNumber: true,
			employeeName: true,
			email: true,
			meta: true,
			initiatedById: true,
		},
	});
	if (!claim) throw new ApiError(404, "Medical claim not found");
	if (claim.workspaceId !== params.workspaceId) {
		throw new ApiError(403, "Medical claim does not belong to your workspace");
	}

	const meta = readClaimMeta(claim.meta);
	const cooldown = getReminderCooldownMinutes();
	if (typeof meta.lastReminderAt === "string" && cooldown > 0) {
		const nextAllowed = new Date(meta.lastReminderAt).getTime() + cooldown * 60_000;
		if (now.getTime() < nextAllowed) {
			throw new ApiError(
				429,
				`A reminder was already sent at ${formatIstDateTime(meta.lastReminderAt)}. You can send another after ${formatIstDateTime(new Date(nextAllowed))}.`,
			);
		}
	}

	const sender = await prisma.user.findUnique({
		where: { id: params.userId },
		select: { first_name: true, last_name: true },
	});
	const senderName = sender ? `${sender.first_name} ${sender.last_name}`.trim() : "An administrator";

	let recipients: string[] = [];
	let recipientLabel = "";

	if (IN_REVIEW_STATUSES.includes(claim.status)) {
		const current = await currentStageOf(claim.id);
		if (!current || !current.approvers.length) {
			throw new ApiError(400, "Nobody is pending on this claim's current stage");
		}
		const sla = current.stage.startedAt
			? computeStageSla(current.stage.startedAt, now)
			: null;
		const emails = current.approvers.map((approver) => approver.email).filter(Boolean) as string[];
		recipients = await sendMedicalNotice({
			to: emails,
			subject: `Reminder: approval pending — medical claim ${claim.referenceNumber}`,
			title: "Approval pending on a medical claim",
			greeting: "Dear Sir/Madam,",
			message: `${senderName} has asked you to expedite the approval of ${claim.employeeName ?? "a retiree"}'s medical claim. It is pending at "${current.stage.stageName ?? `Stage ${current.stage.stageOrder}`}".`,
			claimReference: claim.referenceNumber,
			statusLabel: claimStatusLabel(claim.status),
			details: sla
				? [
						{ label: "Pending since", value: formatIstDateTime(sla.startedAt) },
						{
							label: `Due (${APPROVAL_SLA_WORKING_DAYS} working days)`,
							value: `${formatIstDateTime(sla.dueAt)}${sla.overdue ? " — overdue" : ""}`,
						},
					]
				: [],
			note: "Please approve, reject or send the claim back for clarification.",
			ctaLabel: "Open the claim",
			ctaUrl: frontendUrl(claimLink(claim.id)),
		});
		for (const approver of current.approvers) {
			await notify({
				workspaceId: claim.workspaceId,
				recipientId: approver.id,
				type: "APPROVAL_PENDING",
				title: "Reminder: approval pending",
				body: `${senderName} asked you to expedite medical claim ${claim.referenceNumber}.`,
				link: claimLink(claim.id),
				metadata: { appKey: APP_KEY, subjectType: APP_KEY, subjectId: claim.id },
			}).catch((error: Error) =>
				logger.error(`[MediClaimReminder] notify failed: ${error.message}`),
			);
		}
		recipientLabel = current.approvers.map((approver) => approver.name).join(", ");
	} else if (claim.status === CLAIM_STATUS.AWAITING_EX_EMPLOYEE) {
		if (!claim.email) throw new ApiError(400, "The retiree has no email address on record");
		const tokenRecord = await issueAccessToken(APP_KEY, claim.id);
		await sendWorkflowMail(
			{
				to: claim.email,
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
		recipients = [claim.email];
		recipientLabel = claim.employeeName ?? "the retiree";
	} else if (claim.status === CLAIM_STATUS.CLARIFICATION_REQUESTED) {
		if (!claim.email) throw new ApiError(400, "The retiree has no email address on record");
		recipients = await sendMedicalNotice({
			to: claim.email,
			subject: `Reminder: please update your medical claim ${claim.referenceNumber}`,
			title: "Your medical claim is waiting for you",
			greeting: `Dear ${claim.employeeName || "Sir/Madam"},`,
			message:
				"Your medical claim was sent back for clarification and is still waiting for your changes. Please log in, update the claim and resubmit it.",
			claimReference: claim.referenceNumber,
			statusLabel: "Clarification requested",
			ctaLabel: "Log in to the guest portal",
			ctaUrl: frontendUrl("/guest/login"),
		});
		recipientLabel = claim.employeeName ?? "the retiree";
	} else {
		throw new ApiError(
			400,
			`A reminder can't be sent for a claim that is ${claimStatusLabel(claim.status).toLowerCase()}`,
		);
	}

	if (!recipients.length) {
		throw new ApiError(400, "Nobody with an email address could be reminded");
	}

	const lastReminderAt = now.toISOString();
	await prisma.$transaction(async (tx) => {
		await tx.medicalClaim.update({
			where: { id: claim.id },
			data: {
				meta: mergeClaimMeta(claim.meta, {
					lastReminderAt,
					lastReminderBy: params.userId,
				}) as Prisma.InputJsonValue,
			},
		});
		await tx.activityLog.create({
			data: {
				subjectType: APP_KEY,
				subjectId: claim.id,
				actorId: params.userId,
				action: MEDICAL_ACTIONS.REMINDER_SENT,
				metadata: { reason: `Reminder sent to ${recipientLabel}.` },
			},
		});
	});

	return {
		message: `Reminder sent to ${recipientLabel}.`,
		recipients,
		lastReminderAt,
	};
}

// ── 2. SLA escalation (hourly job) ───────────────────────────────────────────

async function adminsOf(workspaceId: string): Promise<string[]> {
	const rows = await prisma.appAdministrator.findMany({
		where: { workspaceId, app: { key: APP_KEY } },
		select: { userId: true },
	});
	return rows.map((row) => row.userId);
}

export async function runMedicalClaimSlaEscalation(now: Date = new Date()) {
	const stages = await prisma.stageInstance.findMany({
		where: {
			status: "IN_PROGRESS",
			isCurrentIteration: true,
			escalatedTo: null,
			startedAt: { not: null },
			workflow: { subjectType: APP_KEY, isActive: true, status: "IN_PROGRESS" },
		},
		select: {
			id: true,
			stageOrder: true,
			stageName: true,
			startedAt: true,
			workflow: { select: { id: true, subjectId: true, workspaceId: true, currentStage: true } },
			approvals: {
				where: { status: "PENDING" },
				select: {
					approver: { select: { id: true, first_name: true, last_name: true, email: true } },
				},
			},
		},
	});

	let escalated = 0;
	let usedFallback = false;
	const recipientsByWorkspace = new Map<string, string[]>();
	const recipientsFor = async (workspaceId: string) => {
		if (!recipientsByWorkspace.has(workspaceId)) {
			recipientsByWorkspace.set(workspaceId, await getEscalationRecipients(workspaceId));
		}
		return recipientsByWorkspace.get(workspaceId)!;
	};

	for (const stage of stages) {
		try {
			if (!stage.startedAt || stage.workflow.currentStage !== stage.stageOrder) continue;
			const sla = computeStageSla(stage.startedAt, now);
			if (!sla.overdue) continue;

			const claim = await prisma.medicalClaim.findUnique({
				where: { id: stage.workflow.subjectId },
				select: {
					id: true,
					status: true,
					referenceNumber: true,
					employeeName: true,
					totalClaimed: true,
					initiatedById: true,
					initiatedBy: { select: { email: true } },
				},
			});
			if (!claim || !IN_REVIEW_STATUSES.includes(claim.status)) continue;

			const approvers = stage.approvals.map(({ approver }) => ({
				id: approver.id,
				name: `${approver.first_name} ${approver.last_name}`.trim(),
				email: approver.email,
			}));
			const approverEmails = approvers.map((approver) => approver.email).filter(Boolean) as string[];
			const stageLabel = stage.stageName ?? `Stage ${stage.stageOrder}`;

			// The escalation team saved in Medical Claims → Escalation team,
			// else MEDICLAIM_ESCALATION_EMAILS, else the approvers themselves.
			const escalationEmails = await recipientsFor(stage.workflow.workspaceId);
			if (!escalationEmails.length) usedFallback = true;
			const sentTo = await sendMedicalNotice({
				to: escalationEmails.length ? escalationEmails : approverEmails,
				cc: [...approverEmails, claim.initiatedBy?.email ?? null].filter(Boolean) as string[],
				subject: `Escalation: medical claim ${claim.referenceNumber} pending beyond ${APPROVAL_SLA_WORKING_DAYS} working days`,
				title: "Medical claim approval delayed",
				greeting: "Dear Sir,",
				message: `The medical claim of ${claim.employeeName ?? "a retiree"} has been pending at "${stageLabel}" for more than ${APPROVAL_SLA_WORKING_DAYS} working days, beyond the approval SLA.`,
				claimReference: claim.referenceNumber,
				statusLabel: claimStatusLabel(claim.status),
				details: [
					{ label: "Pending with", value: approvers.map((a) => a.name).join(", ") || "—" },
					{ label: "Pending since", value: formatIstDateTime(sla.startedAt) },
					{ label: "Was due", value: formatIstDateTime(sla.dueAt) },
					{
						label: "Claimed amount",
						value: claim.totalClaimed
							? `Rs. ${Number(claim.totalClaimed).toLocaleString("en-IN")}`
							: "—",
					},
				],
				note: "This escalation is sent once per approval stage.",
				ctaLabel: "Open the claim",
				ctaUrl: frontendUrl(claimLink(claim.id)),
			});

			const inApp = new Set([
				...approvers.map((a) => a.id),
				...(await adminsOf(stage.workflow.workspaceId)),
				...(await getEscalationMemberIds(stage.workflow.workspaceId)),
			]);
			for (const recipientId of inApp) {
				await notify({
					workspaceId: stage.workflow.workspaceId,
					recipientId,
					type: "GENERIC",
					title: "Medical claim approval overdue",
					body: `${claim.referenceNumber} has been pending at "${stageLabel}" for more than ${APPROVAL_SLA_WORKING_DAYS} working days and was escalated.`,
					link: claimLink(claim.id),
					metadata: { appKey: APP_KEY, subjectType: APP_KEY, subjectId: claim.id },
				}).catch((error: Error) =>
					logger.error(`[MediClaimSla] notify failed: ${error.message}`),
				);
			}

			await prisma.$transaction(async (tx) => {
				await tx.stageInstance.update({
					where: { id: stage.id },
					data: {
						// Never escalate this stage again; record who was told.
						escalatedTo: (sentTo.length ? sentTo.join(",") : "in-app only").slice(0, 500),
						dueAt: new Date(sla.dueAt),
					},
				});
				await tx.activityLog.create({
					data: {
						subjectType: APP_KEY,
						subjectId: claim.id,
						action: MEDICAL_ACTIONS.SLA_ESCALATED,
						workflowId: stage.workflow.id,
						stageId: stage.id,
						metadata: {
							reason: `Pending at "${stageLabel}" beyond ${APPROVAL_SLA_WORKING_DAYS} working days. Escalated to ${sentTo.join(", ") || "approvers (in-app)"}.`,
						},
					},
				});
			});
			escalated += 1;
		} catch (error) {
			logger.error(
				`[MediClaimSla] Escalation failed for stage ${stage.id}: ${(error as Error).message}`,
			);
		}
	}

	if (usedFallback && escalated > 0) {
		logger.warn(
			"[MediClaimSla] No escalation team saved and MEDICLAIM_ESCALATION_EMAILS is not set; escalations went to the approvers only.",
		);
	}
	logger.info(`[MediClaimSla] ${escalated} overdue approval stage(s) escalated`);
	return { escalated };
}
