// ─────────────────────────────────────────────────────────────────────────────
// Shared by both sync paths (ConSite and InSite): the API only ever gives us
// a machine's CUMULATIVE hour-meter reading (hmr) as of today — never
// yesterday's value. But MachineTelemetry is append-only, one row per
// machine per daily sync run, so "the previous reading" is simply the most
// recent row already stored for that machine before this run.
// dailyOperationHrs is the delta between today's cumulative reading and
// that previous one — i.e. the machine's actual hours of operation since
// the previous reading.
//
// "Since the previous reading" is doing real work in that sentence: the
// delta isn't automatically a single day's hours just because this is a
// daily job. If the sync was skipped for a few days (an outage), or the
// machine itself didn't report anything new for a stretch, the real gap
// between readings can be more than a day — and a flat `delta >= 0` check
// has no way to tell "72 hours over 3 real days" (plausible) apart from
// "72 hours that's supposedly from yesterday" (impossible: no machine runs
// more than 24 engine-hours in a single real day). So the gap is measured
// using each reading's own lastReportedAt (falling back to syncedAt only
// when the source gave none — see utils/reportedDate.ts) rather than
// assuming "this is a daily job, so 1 day elapsed," and the plausibility
// ceiling scales with that real gap (24 * gapDays), not a flat 24.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from "@shared/config/prisma";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type PreviousReading = {
  hmr: number;
  effectiveDate: Date;
};

export type DailyOperationResult = {
  dailyOperationHrs: number | null;
  readingGapDays: number | null;
};

// ── Pure delta + plausibility calculation ───────────────────────────────────
//
// Returns dailyOperationHrs: null (rather than guessing) when:
//   - there's no previous reading at all (machine's first-ever sync) — then
//     readingGapDays is also null, since there's nothing to measure a gap
//     against;
//   - today's reading is LESS than the previous one — a decreasing
//     cumulative HMR means the meter was reset, the serial number was
//     reassigned to a different physical machine, or the reading is bad;
//   - the delta exceeds what's physically possible even accounting for the
//     real gap (24 hours per day actually elapsed) — the case a flat
//     `delta >= 0` check used to miss entirely (see header).
//
// readingGapDays is still returned (non-null) in the negative-delta and
// impossible-delta cases — the gap itself is a real, known fact about this
// reading, independent of whether the delta it produced turned out to be
// usable.

export function computeDailyOperationHrs(
  currentHmr: number,
  currentEffectiveDate: Date,
  previous: PreviousReading | null,
): DailyOperationResult {
  if (previous === null) {
    return { dailyOperationHrs: null, readingGapDays: null };
  }

  const gapMs =
    currentEffectiveDate.getTime() - previous.effectiveDate.getTime();
  // Floored at 1, not 0: a same-day re-run (e.g. a manual one-off sync
  // shortly after the scheduled job already ran) has a gapMs under a day,
  // but treating that as "0 days elapsed" would make the plausibility
  // ceiling below 0 and reject every same-day re-run's delta outright,
  // even a perfectly ordinary small one.
  const gapDays = Math.max(1, Math.round(gapMs / MS_PER_DAY));

  const delta = currentHmr - previous.hmr;
  if (delta < 0) {
    return { dailyOperationHrs: null, readingGapDays: gapDays };
  }

  const maxPlausibleHours = 24 * gapDays;
  if (delta > maxPlausibleHours) {
    return { dailyOperationHrs: null, readingGapDays: gapDays };
  }

  return { dailyOperationHrs: delta, readingGapDays: gapDays };
}

// ── Batched "previous reading per machine" lookup ───────────────────────────
//
// One query for the whole sync run, not one query per machine — same
// batching discipline as the rest of this migration. Must be called BEFORE
// this run's rows are inserted: every row in a single run shares the exact
// same syncedAt, so looking this up mid-run (after some of this run's own
// rows are already written) risks a row diffing against itself instead of
// against the prior reading.
//
// effectiveDate falls back to the stored row's own syncedAt when
// lastReportedAt is null — true for any row written before that column
// existed, so historical data still produces a usable (if less precise)
// gap instead of breaking the lookup entirely.
//
// Uses Postgres DISTINCT ON (via Prisma's `distinct`) against the existing
// [machineSerialNumber, syncedAt] index — cheap, no extra index needed.

export async function getPreviousReadingMap(
  machineSerialNumbers: string[],
): Promise<Map<string, PreviousReading>> {
  const map = new Map<string, PreviousReading>();
  if (machineSerialNumbers.length === 0) return map;

  const latestRows = await prisma.machineTelemetry.findMany({
    where: { machineSerialNumber: { in: machineSerialNumbers } },
    orderBy: [{ machineSerialNumber: "asc" }, { syncedAt: "desc" }],
    distinct: ["machineSerialNumber"],
    select: {
      machineSerialNumber: true,
      hmr: true,
      lastReportedAt: true,
      syncedAt: true,
    },
  });

  for (const row of latestRows) {
    map.set(row.machineSerialNumber, {
      hmr: Number(row.hmr),
      effectiveDate: row.lastReportedAt ?? row.syncedAt,
    });
  }

  return map;
}
