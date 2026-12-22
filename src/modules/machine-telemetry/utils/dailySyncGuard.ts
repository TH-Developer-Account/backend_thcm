// ─────────────────────────────────────────────────────────────────────────────
// Idempotency guard for the daily (unfiltered) machine-telemetry sync.
//
// Why this exists: the daily cron schedule is re-registered on every
// worker-process start (registerMachineTelemetrySyncSchedule(), called
// un-awaited from worker.ts) with no guard against being re-added in quick
// succession — e.g. a crash-loop, or a deploy bouncing the process near
// the scheduled hour. BullMQ de-duplicates the repeatable *schedule* by
// its options, but that doesn't rule out an extra enqueued run close to
// the real one if re-registration races with the schedule's own
// bookkeeping. Rather than depend on getting that internal timing
// airtight (which would need BullMQ-version-specific detail and deploy
// logs this module doesn't have), this checks the actual outcome such a
// race would produce — a second full sync for a day that's already
// synced — and skips it.
//
// Deliberately keyed off "does any MachineTelemetry row already have
// today's date" rather than a separate "last successful run" marker: the
// daily job already runs with attempts: 1 and the documented stance that
// "a full re-run tomorrow is the correct behavior for anything that still
// fails" (see machineTelemetry.queue.ts) — so a same-day retry was never
// a supported scenario, whether the first run fully succeeded or
// partially failed partway through. This guard just makes that existing
// assumption hold even when the trigger itself fires twice, rather than
// introducing a new kind of same-day retry nothing else in this system
// expects. One consequence worth knowing: if the first run partially
// failed (e.g. ConSite succeeded, InSite threw), a second trigger the
// same day is still skipped — exactly the same "wait for tomorrow"
// behavior a single, non-duplicated failed run would already get.
//
// "Today" here is the server process's own local calendar day (via
// Date's local-time methods) — deliberately simple for now rather than
// pinned to IST, since that's a separate decision to revisit later. If
// the server's clock/timezone ever disagrees with the business day this
// is meant to track, this boundary can be a few hours off; worth
// reconsidering once that's settled.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from "@shared/config/prisma";

function getStartOfToday(now: Date): Date {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  return startOfToday;
}

export async function hasSyncedToday(now: Date = new Date()): Promise<boolean> {
  const startOfToday = getStartOfToday(now);

  // select: machineSerialNumber rather than a guessed primary-key field
  // name — it's confirmed present on this model and all we need is
  // existence, not any particular column.
  const existingRow = await prisma.machineTelemetry.findFirst({
    where: { syncedAt: { gte: startOfToday } },
    select: { machineSerialNumber: true },
  });

  return existingRow !== null;
}
