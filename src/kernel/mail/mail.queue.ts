import { Queue, Worker, Job } from "bullmq";
import transporter, { MAIL_FROM } from "@kernel/mail/mail.config";
import { compileTemplate } from "./mail.template";
import logger from "@shared/utils/logger";
import { redisConnectionQueue } from "@shared/config/redis";

// ─────────────────────────────────────────────────────────────────────────────
// MailJobPayload — everything a job needs to send one email.
//
// templateName maps directly to a file in src/kernel/mail/email-templates/
// templateData is the context injected into that template.
// attachments are given as URLs (e.g. signed S3 links), never as file bytes,
// so Redis stays small.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// TEST MARKER — a mail with `testMode: true` gets "TEST EMAIL, PLEASE IGNORE" in its
// subject and a banner at the top of its body. It is opt-in per mail, so only the
// modules that set it (currently CPP) are affected. Remove `testMode` from the CPP
// senders (or set MAIL_TEST_MARKER to false here) to switch it off.
// ─────────────────────────────────────────────────────────────────────────────

const MAIL_TEST_MARKER = true;
const TEST_MAIL_TEXT = "TEST EMAIL, PLEASE IGNORE";

const withTestSubject = (subject: string, testMode?: boolean) =>
	MAIL_TEST_MARKER && testMode ? `[${TEST_MAIL_TEXT}] ${subject}` : subject;

// Banner placed at the very top of the mail body. Inline styles only (mail clients).
const TEST_MAIL_BANNER = `<div style="margin:0; padding:10px 16px; background-color:#fef3c7; border-bottom:2px solid #f59e0b; color:#92400e; font-family:Arial,Helvetica,sans-serif; font-size:14px; font-weight:bold; text-align:center;">${TEST_MAIL_TEXT}</div>`;

const withTestBanner = (html: string, testMode?: boolean) => {
	if (!MAIL_TEST_MARKER || !testMode) return html;
	// After the opening <body ...> tag; if a template has none, put it first.
	const bodyOpen = /<body\b[^>]*>/i;
	return bodyOpen.test(html)
		? html.replace(bodyOpen, (tag) => `${tag}${TEST_MAIL_BANNER}`)
		: `${TEST_MAIL_BANNER}${html}`;
};

export interface MailJobPayload {
	to: string | string[];
	cc?: string | string[];
	subject: string;
	templateName: string;
	templateData: Record<string, unknown>;
	attachments?: { filename: string; path: string }[];
	/** Marks the mail as a test (subject + body banner). Set by CPP only. */
	testMode?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Redis connection config
//
// WHY separate `connection` object: BullMQ requires the same connection object
// passed to both Queue and Worker — reusing it avoids two separate Redis
// clients for the same purpose.
// ─────────────────────────────────────────────────────────────────────────────

const QUEUE_NAME = "mail-queue";

// ── Queue (producer side) ─────────────────────────────────────────────────────
// Controllers only import addMailJob — they never touch the queue directly.

export const mailQueue = new Queue<MailJobPayload>(QUEUE_NAME, {
	connection: redisConnectionQueue,
	defaultJobOptions: {
		attempts: 3,
		backoff: {
			// Exponential: attempt 1 fails → wait 2s, attempt 2 fails → wait 4s
			type: "exponential",
			delay: 2000,
		},
		// Auto-remove completed/failed jobs — keeps Redis lean.
		// Retain last 50 completed and last 100 failed for debugging.
		removeOnComplete: { count: 50 },
		removeOnFail: { count: 100 },
	},
});

// ── Worker (consumer side) ────────────────────────────────────────────────────
// Runs in the same process. A single concurrency slot keeps us well under the
// SES sending rate, which is low while the account is in the sandbox.

const mailWorker = new Worker<MailJobPayload>(
	QUEUE_NAME,
	async (job: Job<MailJobPayload>) => {
		const { to, cc, templateName, templateData, attachments, testMode } =
			job.data;
		const subject = withTestSubject(job.data.subject, testMode);

		// {{subject}} in the template (page title, inbox preview) shows the marked subject too.
		const html = withTestBanner(
			compileTemplate(
				templateName,
				testMode ? { ...templateData, subject } : templateData,
			),
			testMode,
		);

		await transporter.sendMail({
			from: MAIL_FROM,
			to,
			...(cc ? { cc } : {}),
			subject,
			html,
			...(attachments?.length ? { attachments } : {}),
		});

		logger.info(
			`[MailWorker] Sent "${subject}" → ${[to].flat().join(", ")} ` +
				`(job ${job.id}, attempt ${job.attemptsMade + 1})`,
		);
	},
	{
		connection: redisConnectionQueue,
		concurrency: 1,
	},
);

// ─────────────────────────────────────────────────────────────────────────────
// Worker event handlers
//
// WHY log on "failed" (not just "error"): BullMQ fires "failed" only after
// all retry attempts are exhausted. "error" fires on every attempt failure.
// We want silent retry during attempts, and a single final log on exhaustion.
// ─────────────────────────────────────────────────────────────────────────────

mailWorker.on("failed", (job, error) => {
	logger.error(
		`[MailWorker] Job ${job?.id} exhausted all retries. ` +
			`Subject: "${job?.data?.subject}". Error: ${error.message}`,
	);
});

mailWorker.on("error", (error) => {
	// Worker-level errors (e.g. Redis disconnect) — not job-level failures
	logger.error(`[MailWorker] Worker error: ${error.message}`);
});

export default mailWorker;
