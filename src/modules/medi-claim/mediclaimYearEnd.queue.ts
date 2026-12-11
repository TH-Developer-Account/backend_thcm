import { Queue } from "bullmq";
import { redisConnectionQueue } from "@shared/config/redis";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaimYearEnd.queue.ts
//
// Daily year-end job: expires unsubmitted claims and sends reminders. Same
// Queue/Worker split as crfShortfallAutoResolve.queue.ts. Runs at 09:00 IST so
// emails arrive in working hours.
// ─────────────────────────────────────────────────────────────────────────────

export const MEDICAL_YEAR_END_QUEUE_NAME = "medical-claim-year-end";
export const MEDICAL_YEAR_END_JOB_NAME = "daily";

export type MedicalYearEndJobData = Record<string, never>;

export const mediclaimYearEndQueue = new Queue<MedicalYearEndJobData>(
  MEDICAL_YEAR_END_QUEUE_NAME,
  {
    connection: redisConnectionQueue,
    defaultJobOptions: {
      // No retry: reminders are recorded per claim, so tomorrow's run picks up
      // anything today's run missed.
      attempts: 1,
      removeOnComplete: { age: 60 * 60 * 24 * 7 },
      removeOnFail: { age: 60 * 60 * 24 * 30 },
    },
  },
);

// Call ONCE at worker startup. BullMQ de-duplicates repeatable jobs by their
// repeat options, so calling it on every restart does not create duplicates.
export async function registerMedicalYearEndSchedule(): Promise<void> {
  await mediclaimYearEndQueue.add(
    MEDICAL_YEAR_END_JOB_NAME,
    {},
    { repeat: { pattern: "0 9 * * *", tz: "Asia/Kolkata" } },
  );
}
