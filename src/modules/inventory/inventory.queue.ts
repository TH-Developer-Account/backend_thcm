// modules/inventory/inventory.queue.ts
//
// Queue for the daily plant+dealer inventory sync. Same Queue/Worker
// split as every other BullMQ job in this codebase — the one difference
// is this job is cron-scheduled (repeat), not controller-triggered, same
// as machine-telemetry-sync / machine-billing-sync.

import { Queue } from "bullmq";
import { redisConnectionQueue } from "@shared/config/redis";

export const INVENTORY_SYNC_QUEUE_NAME = "inventory-sync";
export const INVENTORY_SYNC_JOB_NAME = "daily-sync";

// No per-job data — runInventorySync always pulls the full current
// snapshot from both feeds; there's nothing for an individual job to be
// parameterized with, same reasoning as crfShortfallAutoResolve.queue.ts's
// CrfShortfallAutoResolveJobData.
export type InventorySyncJobData = Record<string, never>;

export const inventorySyncQueue = new Queue<InventorySyncJobData>(
  INVENTORY_SYNC_QUEUE_NAME,
  {
    connection: redisConnectionQueue,
    defaultJobOptions: {
      // Not retried — a failed run just means today's sync waits for
      // tomorrow's 4am fire, same as machine-telemetry-sync /
      // machine-billing-sync (both OData sources are re-pulled as a full
      // snapshot every run, so there's nothing a same-day retry recovers
      // that tomorrow's run wouldn't already pick up).
      attempts: 1,
      removeOnComplete: { age: 60 * 60 * 24 * 7 }, // 7 days of run history
      removeOnFail: { age: 60 * 60 * 24 * 30 },
    },
  },
);

// Registers the 4am-daily repeat rule. Call this ONCE at process startup
// (worker.ts) — BullMQ de-duplicates repeatable jobs by their repeat
// options, so calling this again on every restart does not create
// duplicate schedules.
export async function registerInventorySyncSchedule(): Promise<void> {
  await inventorySyncQueue.add(
    INVENTORY_SYNC_JOB_NAME,
    {},
    { repeat: { pattern: "0 4 * * *" } },
  );
}
