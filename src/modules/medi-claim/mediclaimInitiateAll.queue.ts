import { Queue } from "bullmq";
import { redisConnectionQueue } from "@shared/config/redis";

// ─────────────────────────────────────────────────────────────────────────────
// mediclaimInitiateAll.queue.ts
//
// "Initiate all" on the retiree enrollment list: creates a claim and emails
// the claim-form link for every retiree on the current year's list who has no
// claim yet and has an email and mobile. Up to ~1000 emails, so it runs in
// the worker, one retiree at a time. Progress and the result are recorded on
// an ImportExportLog (type MEDICAL_ENROLLMENT_IMPORT) like the other bulk jobs.
// ─────────────────────────────────────────────────────────────────────────────

export type MedicalClaimInitiateAllJobData = {
  workspaceId: string;
  financialYear: number;
  requestedBy: string; // userId who pressed "Initiate all"
  logId: string; // ImportExportLog record ID
};

export const mediclaimInitiateAllQueue = new Queue<MedicalClaimInitiateAllJobData>(
  "medical-claim-initiate-all",
  {
    connection: redisConnectionQueue,
    defaultJobOptions: {
      // No automatic retry: a retry would re-run rows already emailed. The
      // job skips retirees who already have a claim, but a partial failure is
      // clearer to fix by pressing Initiate all again.
      attempts: 1,
      removeOnComplete: { age: 60 * 60 * 24 },
      removeOnFail: { age: 60 * 60 * 24 * 7 },
    },
  },
);
