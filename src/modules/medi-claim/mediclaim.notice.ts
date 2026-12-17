import { addMailJob } from "@mail/mail.service";
import logger from "@shared/utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaim.notice.ts
//
// One helper for the medical-claim emails added with the Dec 2026 change set
// (rejection, SLA escalation, reminders). They all use the generic
// "medi-claim-notice" template: greeting, message, optional claim summary,
// optional note and a button. A mail failure is logged, never thrown, so it
// can never undo the action that triggered it.
// ─────────────────────────────────────────────────────────────────────────────

export type MedicalNotice = {
	to: string | string[];
	cc?: string | string[];
	subject: string;
	title: string;
	greeting?: string;
	message: string;
	claimReference?: string | null;
	statusLabel?: string | null;
	/** Extra rows under the claim reference, e.g. { label: "Pending with", value: "Asha" }. */
	details?: Array<{ label: string; value: string }>;
	note?: string | null;
	ctaLabel?: string | null;
	ctaUrl?: string | null;
};

const unique = (values: Array<string | null | undefined>): string[] => {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const email = value?.trim().toLowerCase();
		if (!email || seen.has(email)) continue;
		seen.add(email);
		out.push(email);
	}
	return out;
};

export async function sendMedicalNotice(notice: MedicalNotice): Promise<string[]> {
	const to = unique([notice.to].flat());
	if (!to.length) return [];
	const cc = unique([notice.cc ?? []].flat()).filter((email) => !to.includes(email));
	try {
		await addMailJob({
			to,
			...(cc.length ? { cc } : {}),
			subject: notice.subject,
			templateName: "medi-claim-notice",
			templateData: {
				title: notice.title,
				greeting: notice.greeting ?? "Dear Sir/Madam,",
				message: notice.message,
				claimReference: notice.claimReference ?? null,
				statusLabel: notice.statusLabel ?? null,
				details: notice.details ?? [],
				note: notice.note ?? null,
				ctaLabel: notice.ctaLabel ?? null,
				ctaUrl: notice.ctaUrl ?? null,
			},
		});
		return [...to, ...cc];
	} catch (error) {
		logger.error(
			`[MediClaimNotice] "${notice.subject}" failed: ${(error as Error).message}`,
		);
		return [];
	}
}

export const frontendUrl = (path: string): string =>
	`${process.env.FRONTEND_URL ?? ""}${path}`;

/** Escalation recipients (Vijay Sir / Appaiah Sir): MEDICLAIM_ESCALATION_EMAILS="a@x.com,b@x.com". */
export const getEscalationEmails = (): string[] =>
	unique((process.env.MEDICLAIM_ESCALATION_EMAILS ?? "").split(","));

export const formatInr = (value: number): string =>
	`Rs. ${value.toLocaleString("en-IN", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	})}`;

export const formatIstDateTime = (value: Date | string): string =>
	new Date(value).toLocaleString("en-IN", {
		timeZone: "Asia/Kolkata",
		day: "2-digit",
		month: "short",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
