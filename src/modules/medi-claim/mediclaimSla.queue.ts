import { Queue } from "bullmq";
import { redisConnectionQueue } from "@shared/config/redis";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaimSla.queue.ts
//
// Hourly approval-SLA sweep for medical claims (see runMedicalClaimSlaEscalation
// in mediclaim.reminders.ts). Same Queue/Worker split as mediclaimYearEnd.queue.ts.
// Runs at :20 past every hour from 09:00 to 19:00 IST, Monday to Saturday, so
// escalation mails go out in office hours. A stage is escalated only once
// (StageInstance.escalatedTo), so running more often never repeats a mail.
// ─────────────────────────────────────────────────────────────────────────────

export const MEDICAL_SLA_QUEUE_NAME = "medical-claim-sla";
export const MEDICAL_SLA_JOB_NAME = "hourly";

export type MedicalSlaJobData = Record<string, never>;

export const mediclaimSlaQueue = new Queue<MedicalSlaJobData>(MEDICAL_SLA_QUEUE_NAME, {
	connection: redisConnectionQueue,
	defaultJobOptions: {
		// No retry: the next hourly run picks up anything this one missed.
		attempts: 1,
		removeOnComplete: { age: 60 * 60 * 24 * 3 },
		removeOnFail: { age: 60 * 60 * 24 * 14 },
	},
});

// Call ONCE at worker startup. BullMQ de-duplicates repeatable jobs by their
// repeat options, so calling it on every restart does not create duplicates.
export async function registerMedicalSlaSchedule(): Promise<void> {
	await mediclaimSlaQueue.add(
		MEDICAL_SLA_JOB_NAME,
		{},
		{ repeat: { pattern: "20 9-19 * * 1-6", tz: "Asia/Kolkata" } },
	);
}
