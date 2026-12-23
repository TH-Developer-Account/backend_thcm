// ─────────────────────────────────────────────────────────────────────────────
// One-off backfill for MachineTelemetry rows written by a worker build that
// predates lastReportedAt/readingGapDays (the reportedDate.ts /
// dailyOperation.ts gap-aware rewrite) — those rows have operationDate
// populated but lastReportedAt and readingGapDays left NULL, since the
// insert path running at the time never set them.
//
// Two passes, run in this order because pass 2 depends on pass 1's output:
//
//   1. lastReportedAt — re-derived from each row's own stored operationDate
//      using the exact same parsers the live sync uses
//      (parseConSiteOperationDate / parseInsiteLastReportedDate), falling
//      back to the row's own syncedAt on failure — identical logic to
//      mapConSiteRecordToTelemetryRow/mapInsiteRecordToTelemetryRow, just
//      applied after the fact instead of at sync time. The two source
//      formats (ConSite's strict YYYY/MM/DD vs InSite's ISO 8601) don't
//      overlap, so trying the ConSite parser first and falling through to
//      the InSite parser works without needing to know which source wrote
//      a given row.
//
//   2. readingGapDays — once every row has a real lastReportedAt, walk each
//      machine's rows in the same chronological order the live sync's own
//      getPreviousReadingMap relies on (syncedAt ascending — see
//      utils/dailyOperation.ts), and reuse computeDailyOperationHrs to get
//      the gap against the previous row. Only readingGapDays is taken from
//      that result and only written where it's still NULL — dailyOperationHrs
//      is already populated for these legacy rows and is deliberately left
//      untouched here, since backfilling it wasn't asked for and risks
//      silently changing numbers someone may already have reported on.
//
// Defaults to a dry run: logs what WOULD change, writes nothing. Pass
// --execute to actually perform the updates.
//
// Writes are one batched `UPDATE ... FROM (VALUES ...)` per chunk rather
// than one round-trip per row — deliberately, after an earlier per-row
// version (WRITE_BATCH_SIZE individual update() calls inside one
// $transaction) ran out of heap partway through pass 1 on a real dataset.
//
// Usage (--transpile-only skips full project type-checking, which this
// project's size makes worth avoiding for a one-off script):
//   ts-node --transpile-only scripts/backfillMachineTelemetryReportedDates.ts            (dry run)
//   ts-node --transpile-only scripts/backfillMachineTelemetryReportedDates.ts --execute  (writes)
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from "@shared/config/prisma";
import { Prisma } from "../prisma/generated/prisma/client";
import logger from "@shared/utils/logger";
import { computeDailyOperationHrs } from "@modules/machine-telemetry/utils/dailyOperation";
import {
  parseConSiteOperationDate,
  parseInsiteLastReportedDate,
} from "@modules/machine-telemetry/utils/reportedDate";

const READ_BATCH_SIZE = 1000;
const WRITE_BATCH_SIZE = 1000;

const isDryRun = !process.argv.includes("--execute");

// ── Shared batched writer ───────────────────────────────────────────────────
//
// Replaces what was originally WRITE_BATCH_SIZE individual
// prisma.machineTelemetry.update() calls bundled into one $transaction per
// chunk — that's one network round-trip per ROW (up to 196,000 of them
// across a full run), which is what actually exhausted the Node heap on a
// real run, not the row volume itself. This does the whole chunk as ONE
// UPDATE ... FROM (VALUES ...) statement — one round-trip per chunk instead
// of per row. columnName/sqlType are only ever passed as the two literal
// strings below (never user input), so building the column/type fragment
// with Prisma.raw is safe here.
async function batchedRawUpdate(
  columnName: "lastReportedAt" | "readingGapDays",
  sqlType: "timestamp" | "int",
  updates: { id: string; value: Date | number }[],
): Promise<void> {
  for (let offset = 0; offset < updates.length; offset += WRITE_BATCH_SIZE) {
    const chunk = updates.slice(offset, offset + WRITE_BATCH_SIZE);

    await prisma.$executeRaw(Prisma.sql`
      UPDATE "MachineTelemetry" AS t
      SET ${Prisma.raw(`"${columnName}"`)} = v.value
      FROM (VALUES ${Prisma.join(
        chunk.map(
          (update) =>
            Prisma.sql`(${update.id}::text, ${update.value}::${Prisma.raw(sqlType)})`,
        ),
      )}) AS v(id, value)
      WHERE t.id = v.id
    `);
  }
}

// ── Pass 1: lastReportedAt ──────────────────────────────────────────────────

// Pure — mirrors mapConSiteRecordToTelemetryRow/mapInsiteRecordToTelemetryRow's
// "ALWAYS resolved, never left null" resolution, just reading operationDate
// back out of a stored row instead of a fresh API record. ConSite's
// YYYY/MM/DD pattern and InSite's ISO 8601 pattern don't overlap, so trying
// both parsers in turn is unambiguous without knowing the row's source.
function resolveLastReportedAt(
  operationDate: string | null,
  syncedAt: Date,
): Date {
  return (
    parseConSiteOperationDate(operationDate) ??
    parseInsiteLastReportedDate(operationDate) ??
    syncedAt
  );
}

async function backfillLastReportedAt(): Promise<number> {
  let updated = 0;
  let cursor: string | undefined;

  for (;;) {
    const rows = await prisma.machineTelemetry.findMany({
      where: { lastReportedAt: null },
      orderBy: { id: "asc" },
      take: READ_BATCH_SIZE,
      ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      select: { id: true, operationDate: true, syncedAt: true },
    });

    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;

    const updates = rows.map((row) => ({
      id: row.id,
      lastReportedAt: resolveLastReportedAt(row.operationDate, row.syncedAt),
    }));

    if (isDryRun) {
      logger.info(
        `[BackfillReportedDates] (dry run) would set lastReportedAt on ${updates.length} row(s), e.g. ${updates[0].id} -> ${updates[0].lastReportedAt.toISOString()}`,
      );
    } else {
      await batchedRawUpdate(
        "lastReportedAt",
        "timestamp",
        updates.map((update) => ({
          id: update.id,
          value: update.lastReportedAt,
        })),
      );
    }

    updated += updates.length;
  }

  return updated;
}

// ── Pass 2: readingGapDays ───────────────────────────────────────────────────

async function backfillReadingGapDays(): Promise<number> {
  const machineSerialNumbers = await prisma.machineTelemetry.findMany({
    where: { readingGapDays: null },
    distinct: ["machineSerialNumber"],
    select: { machineSerialNumber: true },
  });

  let updated = 0;

  for (const { machineSerialNumber } of machineSerialNumbers) {
    // Every row for this machine, not just the ones missing readingGapDays —
    // an already-populated row can still be the "previous reading" a null
    // one needs to diff against. Ordered by syncedAt ascending, same
    // chronology getPreviousReadingMap relies on for the live sync.
    const rows = await prisma.machineTelemetry.findMany({
      where: { machineSerialNumber },
      orderBy: { syncedAt: "asc" },
      select: {
        id: true,
        hmr: true,
        lastReportedAt: true,
        operationDate: true,
        syncedAt: true,
        readingGapDays: true,
      },
    });

    const updates: { id: string; readingGapDays: number }[] = [];
    let previous: { hmr: number; effectiveDate: Date } | null = null;

    for (const row of rows) {
      // Recomputed rather than trusted as-is: in a dry run (or if pass 2 is
      // ever run on its own) lastReportedAt may not be committed to the DB
      // yet, so falling back to resolveLastReportedAt keeps this pass
      // correct independent of whether pass 1 actually wrote first.
      const effectiveDate =
        row.lastReportedAt ??
        resolveLastReportedAt(row.operationDate, row.syncedAt);
      const hmr = Number(row.hmr);

      if (row.readingGapDays === null) {
        const { readingGapDays } = computeDailyOperationHrs(
          hmr,
          effectiveDate,
          previous,
        );
        if (readingGapDays !== null) {
          updates.push({ id: row.id, readingGapDays });
        }
      }

      previous = { hmr, effectiveDate };
    }

    if (updates.length === 0) continue;

    if (isDryRun) {
      logger.info(
        `[BackfillReportedDates] (dry run) would set readingGapDays on ${updates.length} row(s) for ${machineSerialNumber}, e.g. ${updates[0].id} -> ${updates[0].readingGapDays}`,
      );
    } else {
      await batchedRawUpdate(
        "readingGapDays",
        "int",
        updates.map((update) => ({
          id: update.id,
          value: update.readingGapDays,
        })),
      );
    }

    updated += updates.length;
  }

  return updated;
}

// ── Entry point ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  logger.info(
    `[BackfillReportedDates] Starting ${isDryRun ? "DRY RUN (pass --execute to write)" : "EXECUTE"}.`,
  );

  const lastReportedAtCount = await backfillLastReportedAt();
  logger.info(
    `[BackfillReportedDates] Pass 1 complete: ${lastReportedAtCount} row(s) ${isDryRun ? "would have" : ""} lastReportedAt backfilled.`,
  );

  const readingGapDaysCount = await backfillReadingGapDays();
  logger.info(
    `[BackfillReportedDates] Pass 2 complete: ${readingGapDaysCount} row(s) ${isDryRun ? "would have" : ""} readingGapDays backfilled.`,
  );

  if (isDryRun) {
    logger.info(
      "[BackfillReportedDates] Dry run finished — no rows were changed. Re-run with --execute to apply.",
    );
  }
}

main()
  .catch((error) => {
    logger.error(`[BackfillReportedDates] Failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
