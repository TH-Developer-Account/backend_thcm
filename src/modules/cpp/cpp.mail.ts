// cpp.mail.ts — the "CPP approved" mail to TCS, CC the proposer.
//
// Called from the workflow's final-approval hook (workflowSubject.helper.ts, subject type
// CPP_REQUEST) after the approval transaction has committed, so it reads through the shared
// prisma client and never takes a transaction.
//
//   To   everyone in the TCS role of the approval matrix (and only them)
//   CC   the proposer (sendWorkflowMail adds the initiator as CC)
//   Att. the CPP PDF + ZINFOUPDATE_ME11 + ZCHANGEINFO text files (built in cpp.export.service.ts)
//
// The mail never throws: an approval must not fail because a mail could not be sent. A file
// that cannot be built is left out and the mail says why.
//
// Every attempt is written to the activity log (CPP_TCS_MAIL_TRIGGERED / _FAILED / _SKIPPED)
// with the time it was triggered and the To / CC addresses, so the audit trail shows who was
// mailed and when. "Triggered" means handed to the mail queue, not delivered by SMTP.
//
// The TRIGGERED row is written BEFORE the PDF is rendered, so the PDF attached to this mail
// already lists the mail in its audit trail. A failure afterwards adds a FAILED row.
import { createHash } from "crypto";

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import { sendWorkflowMail } from "@kernel/mail/workFlowEmail.services";
import { issueAccessToken } from "@shared/services/accessToken.services";

import {
	CPP_SUBJECT_TYPE,
	CPP_TCS_ROLE_KEY,
	PLANT_CODE_BY_NAME,
	plantCodeOf,
} from "./cpp.constants";
import { buildCppTextAttachments, renderCppPdf } from "./cpp.export.service";
import {
	masterPlantsOf,
	recommendedSupplierOf,
	safeFileName,
} from "./cpp.helper";
import { errorText, fullName, str } from "./cpp.utils";
import { getConditionDef } from "./cpp.rules";

const TEMPLATE_NAME = "cpp-approved";
const PLANT_NOTICE_TEMPLATE = "cpp-plant-notice";

/** Nodemailer attachment shape; base64 so it survives the mail queue as JSON. */
export type CppMailAttachment = {
	filename: string;
	content: string;
	encoding: "base64";
	contentType: string;
};

type MailFile = { name: string; description: string; sha256?: string };

type MailLogPerson = { userId?: string; name: string; email: string };

type TcsMailAction =
	| "CPP_TCS_MAIL_TRIGGERED"
	| "CPP_TCS_MAIL_FAILED"
	| "CPP_TCS_MAIL_SKIPPED";

const sha256 = (content: string | Buffer) =>
	createHash("sha256").update(content).digest("hex");

const istDate = (date: Date) =>
	new Intl.DateTimeFormat("en-IN", {
		timeZone: "Asia/Kolkata",
		day: "2-digit",
		month: "short",
		year: "numeric",
	}).format(date);

/** Active users in the TCS role of the request's workspace, in matrix order, with an email. */
const tcsRecipients = async (workspaceId: string) => {
	const seats = await prisma.cppSlotAssignment.findMany({
		where: { workspaceId, roleKey: CPP_TCS_ROLE_KEY, scope: "ALL" },
		orderBy: { position: "asc" },
		select: { userId: true },
	});
	const ids = seats.map((s) => s.userId);
	if (ids.length === 0) return [];
	const users = await prisma.user.findMany({
		where: { id: { in: ids }, is_active: true },
		select: { id: true, first_name: true, last_name: true, email: true },
	});
	return ids
		.map((id) => users.find((u) => u.id === id))
		.filter((u): u is (typeof users)[number] => Boolean(u && str(u.email)));
};

/**
 * Writes one activity-log row for a TCS mail attempt: when it was triggered and to whom.
 * `remarks` is what the audit trail (view page and PDF) already shows, so the addresses
 * appear there without any other change. Never throws.
 */
const logTcsMail = async (args: {
	requestId: string;
	action: TcsMailAction;
	triggeredAt: Date;
	to: MailLogPerson[];
	cc: MailLogPerson[];
	subject: string;
	files: string[];
	error?: string;
}) => {
	const addresses = `To: ${args.to.map((p) => p.email).join(", ") || "-"}${
		args.cc.length ? ` | CC: ${args.cc.map((p) => p.email).join(", ")}` : ""
	}`;
	try {
		await prisma.activityLog.create({
			data: {
				subjectType: CPP_SUBJECT_TYPE,
				subjectId: args.requestId,
				// System action. If ActivityLog.actorId is required, pass the final approver here.
				actorId: null,
				action: args.action,
				metadata: {
					triggeredAt: args.triggeredAt.toISOString(),
					to: args.to,
					cc: args.cc,
					subject: args.subject,
					files: args.files,
					...(args.error ? { error: args.error } : {}),
					remarks: args.error ? `${args.error} | ${addresses}` : addresses,
				},
			},
		});
	} catch (error) {
		// Logging must never break an approval.
		logger.error(
			`[CppMail] Could not log TCS mail for ${args.requestId}: ${errorText(error)}`,
		);
	}
};

export const sendCppApprovedMail = async (requestId: string): Promise<void> => {
	// Kept outside the try so the catch can still log who the mail was meant for.
	let triggeredAt = new Date();
	let to: MailLogPerson[] = [];
	let cc: MailLogPerson[] = [];
	let subject = "";

	try {
		const cpp = await prisma.cppRequest.findUnique({
			where: { id: requestId },
			select: {
				id: true,
				workspaceId: true,
				referenceNumber: true,
				category: true,
				plant: true,
				condition: true,
				initiatedById: true,
				sections: true,
			},
		});
		if (!cpp) {
			logger.error(
				`[CppMail] CPP ${requestId} not found; approved mail skipped`,
			);
			return;
		}

		subject = `CPP ${cpp.referenceNumber} approved: files for SAP upload`;

		const recipients = await tcsRecipients(cpp.workspaceId);
		if (recipients.length === 0) {
			logger.warn(
				`[CppMail] Nobody with an email is in the TCS role; approved mail for ${cpp.referenceNumber} not sent`,
			);
			await logTcsMail({
				requestId: cpp.id,
				action: "CPP_TCS_MAIL_SKIPPED",
				triggeredAt,
				to: [],
				cc: [],
				subject,
				files: [],
				error: "No active TCS user with an email address",
			});
			return;
		}

		const proposer = await prisma.user.findUnique({
			where: { id: cpp.initiatedById },
			select: { first_name: true, last_name: true, email: true },
		});
		const supplier = recommendedSupplierOf(cpp.sections);

		to = recipients.map((u) => ({
			userId: u.id,
			name: fullName(u),
			email: str(u.email),
		}));
		cc =
			proposer && str(proposer.email)
				? [
						{
							userId: cpp.initiatedById,
							name: fullName(proposer),
							email: str(proposer.email),
						},
					]
				: [];

		// Logged first, so the PDF rendered below already shows this entry in its audit trail.
		triggeredAt = new Date();
		await logTcsMail({
			requestId: cpp.id,
			action: "CPP_TCS_MAIL_TRIGGERED",
			triggeredAt,
			to,
			cc,
			subject,
			files: [],
		});

		/* ---- files: each one is optional, the mail goes out regardless ---- */
		const attachments: CppMailAttachment[] = [];
		const files: MailFile[] = [];
		const problems: string[] = [];

		try {
			const { buffer } = await renderCppPdf(cpp.id);
			const name = `CPP-${safeFileName(cpp.referenceNumber)}.pdf`;
			attachments.push({
				filename: name,
				content: buffer.toString("base64"),
				encoding: "base64",
				contentType: "application/pdf",
			});
			files.push({
				name,
				description:
					"Price approval form, summary sheet, approval workflow and audit trail",
			});
		} catch (error) {
			logger.error(
				`[CppMail] PDF for ${cpp.referenceNumber} failed: ${errorText(error)}`,
			);
			problems.push(
				"The PDF could not be generated. Download it from the CPP request.",
			);
		}

		try {
			for (const text of await buildCppTextAttachments(cpp.id)) {
				attachments.push({
					filename: text.fileName,
					content: Buffer.from(text.content, "utf8").toString("base64"),
					encoding: "base64",
					contentType: "text/plain; charset=utf-8",
				});
				files.push({
					name: text.fileName,
					description: text.fileName.startsWith("ZINFOUPDATE_ME11")
						? "SAP ME11 upload: new price (with tax code)"
						: "SAP upload: price change (without tax code)",
					sha256: sha256(text.content),
				});
			}
		} catch (error) {
			logger.error(
				`[CppMail] Text files for ${cpp.referenceNumber} failed: ${errorText(error)}`,
			);
			problems.push(
				`The SAP text files could not be generated: ${errorText(error)}`,
			);
		}

		// Long-lived view token, same as the vendor onboarding mail: the TCS team opens
		// the PDF and the text files from the links without logging in.
		const viewToken = await issueAccessToken(
			CPP_SUBJECT_TYPE,
			cpp.id,
			prisma,
			"VIEW_PDF",
		);
		const publicUrl = (path: string) =>
			`${process.env.BACKEND_URL}/api/v1/cpp/public/${path}`;

		const payload = {
			to: to.map((p) => p.email).join(","),
			subject,
			templateName: TEMPLATE_NAME,
			// Marks the mail as a test: subject prefix + banner (see kernel/mail/mail.queue.ts).
			testMode: true,
			templateData: {
				recipientName:
					recipients.length === 1
						? fullName(recipients[0]) || "TCS team"
						: "TCS team",
				referenceNo: cpp.referenceNumber,
				category: cpp.category ?? "",
				plant: cpp.plant ?? "",
				condition:
					getConditionDef(cpp.condition ?? "")?.sheet.replace(
						/^\d+\s*\.\s*/,
						"",
					) ??
					cpp.condition ??
					"",
				supplierName: supplier.name,
				supplierCode: supplier.code,
				proposerName: proposer ? fullName(proposer) : "",
				approvedOn: istDate(new Date()),
				files,
				hasChecksums: files.some((f) => f.sha256),
				problems,
				pdfViewUrl: publicUrl(`pdf/${viewToken.token}`),
				me11Url: publicUrl(`text/${viewToken.token}?file=me11`),
				changeInfoUrl: publicUrl(`text/${viewToken.token}?file=changeinfo`),
				dashboardUrl: `${process.env.FRONTEND_URL ?? ""}/cpp/${cpp.id}/view`,
			},
			attachments,
		};

		// `attachments` needs the MailJobPayload change described in the CPP notes
		// (kernel mail queue). Until then the mail is sent without the files.
		await sendWorkflowMail(
			payload as unknown as Parameters<typeof sendWorkflowMail>[0],
			cpp.initiatedById, // sendWorkflowMail CCs the proposer
		);
		logger.info(
			`[CppMail] Approved mail for ${cpp.referenceNumber} sent to ${recipients.length} TCS user(s) with ${attachments.length} file(s)`,
		);
	} catch (error) {
		logger.error(
			`[CppMail] Approved mail for ${requestId} failed: ${errorText(error)}`,
		);
		// Only once we know who the mail was for (the TRIGGERED row is already written).
		if (to.length > 0) {
			await logTcsMail({
				requestId,
				action: "CPP_TCS_MAIL_FAILED",
				triggeredAt,
				to,
				cc,
				subject,
				files: [],
				error: errorText(error),
			});
		}
	}
};

/** Older name, kept for the final-approval hook that may still call it. */
export const notifyCppApproved = sendCppApprovedMail;


/* ============================ applicable-plant notice ============================ */
// Sent once, on submit. When a request is raised for one plant and also applies to other
// applicable plants, the Plant Head of each of those plants and the SCM Head are told about
// the CPP. It is information only: the approval route still comes from the raised plant.
//
//   To   Plant Head of each other applicable PLANT-group plant (KGP / DWD), and the SCM Head
//   CC   the proposer (sendWorkflowMail adds the initiator as CC)
//   Att. none
//
// Like the TCS mail it never throws, and every send is written to the activity log.

const PLANT_NAME_BY_CODE: Record<string, string> = Object.fromEntries(
	Object.entries(PLANT_CODE_BY_NAME).map(([name, code]) => [code, name]),
);

/** Codes of the other applicable plants (PLANT group) to tell. Spares tells every applicable plant. */
export const plantNoticeCodesOf = (
	raisedPlant: string | null,
	master: Array<{ code: string; group: string }>,
): string[] => {
	const raisedCode = raisedPlant ? plantCodeOf(raisedPlant) : null;
	return master
		.filter((row) => row.group === "PLANT" && row.code !== raisedCode)
		.map((row) => row.code)
		.filter((code) => PLANT_NAME_BY_CODE[code] !== undefined);
};

export const sendCppPlantNotice = async (requestId: string): Promise<void> => {
	try {
		const cpp = await prisma.cppRequest.findUnique({
			where: { id: requestId },
			select: {
				id: true,
				workspaceId: true,
				referenceNumber: true,
				category: true,
				plant: true,
				condition: true,
				initiatedById: true,
				sections: true,
			},
		});
		if (!cpp) return;

		const codes = plantNoticeCodesOf(cpp.plant, masterPlantsOf(cpp.sections));
		if (codes.length === 0) return;

		const plantNames = codes.map((code) => PLANT_NAME_BY_CODE[code]);
		const seats = await prisma.cppSlotAssignment.findMany({
			where: {
				workspaceId: cpp.workspaceId,
				OR: [
					{ roleKey: "PLANT_HEAD", scope: { in: plantNames } },
					{ roleKey: "SCM_HEAD", scope: "ALL" },
				],
			},
			select: { userId: true },
		});
		const ids = [...new Set(seats.map((seat) => seat.userId))];
		if (ids.length === 0) {
			logger.warn(
				`[CppMail] No Plant Head / SCM Head assigned; plant notice for ${cpp.referenceNumber} not sent`,
			);
			return;
		}
		const users = await prisma.user.findMany({
			where: { id: { in: ids }, is_active: true },
			select: { id: true, first_name: true, last_name: true, email: true },
		});
		const recipients = users.filter((u) => str(u.email));
		if (recipients.length === 0) return;

		const proposer = await prisma.user.findUnique({
			where: { id: cpp.initiatedById },
			select: { first_name: true, last_name: true },
		});
		const supplier = recommendedSupplierOf(cpp.sections);
		const subject = `CPP ${cpp.referenceNumber} raised for information (${plantNames.join(", ")})`;
		const to = recipients.map((u) => ({
			userId: u.id,
			name: fullName(u),
			email: str(u.email),
		}));

		await prisma.activityLog.create({
			data: {
				subjectType: CPP_SUBJECT_TYPE,
				subjectId: cpp.id,
				actorId: null,
				action: "CPP_PLANT_NOTICE_TRIGGERED",
				metadata: {
					triggeredAt: new Date().toISOString(),
					plants: plantNames,
					to,
					subject,
					remarks: `Plant notice | To: ${to.map((p) => p.email).join(", ")}`,
				},
			},
		});

		await sendWorkflowMail(
			{
				to: to.map((p) => p.email).join(","),
				subject,
				templateName: PLANT_NOTICE_TEMPLATE,
				testMode: true,
				templateData: {
					recipientName:
						recipients.length === 1 ? fullName(recipients[0]) || "there" : "there",
					referenceNo: cpp.referenceNumber,
					category: cpp.category ?? "",
					plant: cpp.plant ?? "",
					plantNames: plantNames.join(", "),
					condition:
						getConditionDef(cpp.condition ?? "")?.sheet.replace(
							/^\d+\s*\.\s*/,
							"",
						) ??
						cpp.condition ??
						"",
					supplierName: supplier.name,
					supplierCode: supplier.code,
					proposerName: proposer ? fullName(proposer) : "",
					viewUrl: `${process.env.FRONTEND_URL ?? ""}/cpp/${cpp.id}/view`,
				},
			},
			cpp.initiatedById,
		);
	} catch (error) {
		// A mail problem must never undo a successful submit.
		logger.error(
			`[CppMail] Plant notice for ${requestId} failed: ${errorText(error)}`,
		);
	}
};
