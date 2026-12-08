// Queue for the shortfall-auto-resolve sweep. Same Queue/Worker split as
// every other BullMQ job in this codebase (mail, exports, notifications)
// — the one difference is this job is cron-scheduled (repeat), not
// controller-triggered, same as machine-telemetry-sync /
// machine-billing-sync (see modules/machine-telemetry/machineTelemetry.queue.ts).
//
// Runs hourly rather than, say, once a day: SHORTFALL_AUTO_RESOLVE_HOURS
// (crfOrder.service.ts, currently 48) is the SLA on when an unresolved
// shortfall gets auto-placed, and checking hourly keeps the actual delay
// close to that SLA (worst case ~1 hour late) without needing per-CRF
// scheduling.

import { Queue } from "bullmq";
import { redisConnectionQueue } from "@shared/config/redis";

export const CRF_SHORTFALL_AUTO_RESOLVE_QUEUE_NAME =
  "crf-shortfall-auto-resolve";
export const CRF_SHORTFALL_AUTO_RESOLVE_JOB_NAME = "sweep";

// No per-job data — the sweep (runShortfallAutoResolveSweep) always scans
// every CRF past the cutoff; there's nothing for an individual job to be
// parameterized with, unlike e.g. machine-telemetry-sync's optional
// machineSerialNumbers override.
export type CrfShortfallAutoResolveJobData = Record<string, never>;

export const crfShortfallAutoResolveQueue =
  new Queue<CrfShortfallAutoResolveJobData>(
    CRF_SHORTFALL_AUTO_RESOLVE_QUEUE_NAME,
    {
      connection: redisConnectionQueue,
      defaultJobOptions: {
        // Not retried — a failed sweep run just means today's due CRFs
        // wait for the next hourly fire, which is also when any
        // individual CRF that failed inside the sweep itself (see
        // runShortfallAutoResolveSweep's per-CRF try/catch) naturally
        // gets picked up again anyway.
        attempts: 1,
        removeOnComplete: { age: 60 * 60 * 24 * 7 }, // 7 days of run history
        removeOnFail: { age: 60 * 60 * 24 * 30 },
      },
    },
  );

// Registers the hourly repeat rule. Call this ONCE at process startup
// (e.g. from worker.ts) — BullMQ de-duplicates repeatable jobs by their
// repeat options, so calling this again on every restart does not create
// duplicate schedules.
export async function registerCrfShortfallAutoResolveSchedule(): Promise<void> {
  await crfShortfallAutoResolveQueue.add(
    CRF_SHORTFALL_AUTO_RESOLVE_JOB_NAME,
    {},
    { repeat: { pattern: "0 * * * *" } },
  );
}
