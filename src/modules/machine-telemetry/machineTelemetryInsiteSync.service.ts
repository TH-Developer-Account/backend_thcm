// ─────────────────────────────────────────────────────────────────────────────
// Orchestrates the daily "ask InSite for every machine's lat/long/hours"
// sync. Replaces the old C4C path entirely (machineTelemetryC4CSync.service.ts,
// now removed) — InSite's assetDetail endpoint is bulk and paginated, same
// as ConSite, so this is structured like machineTelemetryConSiteSync.ts,
// not like the old one-call-per-machine C4C sync it replaces.
//
// Flow: fetch every InSite asset in bulk (insiteMachineInfo.service.ts) →
// filter to the requested serial numbers → map VIN/lat/long/RuntimeHours
// to a row, validating coordinates AND the hour-meter reading before
// accepting it (see utils/coordinates.ts — a missing/non-numeric
// RuntimeHours must never silently become hmr: 0, since that would both
// misreport today's reading and poison tomorrow's dailyOperationHrs diff)
// → attach dailyOperationHrs/readingGapDays via one batched
// previous-reading lookup (RuntimeHours is InSite's real cumulative
// hour-meter reading, so this is a genuine diff now — not the
// forced-null placeholder the old C4C path used while hmr was still a
// hardcoded 0) → resolve pincode → ensure any unknown VIN gets a bare
// Machine row first (FK safety, same as ConSite) → batch-write into
// MachineTelemetry → log + return a summary.
//
// operationDate is populated from InSite's LastReportedDate (confirmed
// ISO 8601, e.g. "2026-12-21T09:31:09.000Z") — raw passthrough, same as
// ConSite's operationTmDate, just a different format/field name.
// lastReportedAt is derived from that same value (parsed), falling back
// to this run's syncedAt when it's missing or unparseable — see
// utils/reportedDate.ts and utils/dailyOperation.ts for why gap math
// needs a real Date rather than operationDate's raw string.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import {
  fetchAllInsiteMachines,
  InsiteAssetRecord,
} from "./insiteMachineInfo.service";
import {
  computeDailyOperationHrs,
  getPreviousReadingMap,
} from "./utils/dailyOperation";
import { resolvePincodeFromBoundary } from "./utils/pincodeResolver";
import {
  hasValidCoordinates,
  isFiniteNumber,
  toSafeNumber,
} from "./utils/coordinates";
import { parseInsiteLastReportedDate } from "./utils/reportedDate";
import { syncMachineEquipmentDetailsBatch } from "../machine-equipment/machineEquipmentSync.service";

const DB_WRITE_BATCH_SIZE = 500;

type TelemetryRow = {
  machineSerialNumber: string;
  latitude: number;
  longitude: number;
  hmr: number;
  dailyOperationHrs: number | null;
  readingGapDays: number | null;
  pincode: string | null;
  operationDate: string | null;
  lastReportedAt: Date;
  syncedAt: Date;
};

export type SyncOptions = {
  // When provided, the sync writes telemetry only for these serial numbers
  // instead of every machine InSite returns — used for targeted test
  // runs, same meaning this option has always had across every sync in
  // this codebase.
  machineSerialNumber?: string[];
};

export type SyncSummary = {
  total: number;
  succeeded: number;
  failed: number;
  failedSerialNumbers: string[];
};

// ── Mapping (pure) ───────────────────────────────────────────────────────────
//
// dailyOperationHrs and pincode aren't known yet at this stage — see
// enrichRows below. latitude/longitude/hmr all go through toSafeNumber,
// not a bare Number(...) — InSite represents a missing field as JSON null
// (confirmed), and Number(null) is 0, not NaN, which would otherwise let a
// missing reading slip past the main loop's validation as a fake "valid"
// 0 or a fake (0, 0) coordinate instead of the rejection it should
// trigger. See toSafeNumber's comment in utils/coordinates.ts.

type RawTelemetryRow = Omit<
  TelemetryRow,
  "dailyOperationHrs" | "readingGapDays" | "pincode"
>;

function mapInsiteRecordToTelemetryRow(
  record: InsiteAssetRecord,
  syncedAt: Date,
): RawTelemetryRow | null {
  if (!record.VIN) return null;

  // operationDate: raw passthrough of InSite's own reported date, exactly
  // as-is — see the MachineTelemetry model comment and header note above.
  const operationDate = record.LastReportedDate || null;

  // lastReportedAt: ALWAYS resolved (never left null) — falls back to
  // this run's syncedAt only when operationDate is missing or
  // unparseable. Feeds dailyOperationHrs' gap/plausibility check in
  // enrichRows below; see utils/dailyOperation.ts and
  // utils/reportedDate.ts.
  const lastReportedAt = parseInsiteLastReportedDate(operationDate) ?? syncedAt;

  return {
    machineSerialNumber: record.VIN,
    latitude: toSafeNumber(record.Latitude),
    longitude: toSafeNumber(record.Longitude),
    hmr: toSafeNumber(record.RuntimeHours),
    operationDate,
    lastReportedAt,
    syncedAt,
  };
}

// ── Row enrichment (dailyOperationHrs + readingGapDays + pincode) ──────────

async function enrichRows(rows: RawTelemetryRow[]): Promise<TelemetryRow[]> {
  const previousReadingBySerial = await getPreviousReadingMap(
    rows.map((row) => row.machineSerialNumber),
  );

  return rows.map((row) => {
    const { dailyOperationHrs, readingGapDays } = computeDailyOperationHrs(
      row.hmr,
      row.lastReportedAt,
      previousReadingBySerial.get(row.machineSerialNumber) ?? null,
    );

    return {
      ...row,
      dailyOperationHrs,
      readingGapDays,
      pincode: resolvePincodeFromBoundary(row.latitude, row.longitude),
    };
  });
}

// ── Machine existence (FK safety) ───────────────────────────────────────────
//
// MachineTelemetry.machineSerialNumber is FK'd to Machine. InSite can
// return a VIN that hasn't been imported into Machine yet — create a bare
// Machine row for it first, same pattern as ConSite's ensureMachinesExist
// and scripts/importMachines.ts.

// Returns the serial numbers actually created this call, so the caller
// can run the (separate, best-effort) Equipment OData lookup only for
// machines that are genuinely new — not re-check every machine on every
// sync run.
async function ensureMachinesExist(
  machineSerialNumbers: string[],
): Promise<string[]> {
  if (machineSerialNumbers.length === 0) return [];

  const existing = await prisma.machine.findMany({
    where: { machineSerialNumber: { in: machineSerialNumbers } },
    select: { machineSerialNumber: true },
  });
  const existingSet = new Set(
    existing.map((machine) => machine.machineSerialNumber),
  );

  const missing = machineSerialNumbers.filter(
    (serialNumber) => !existingSet.has(serialNumber),
  );
  if (missing.length === 0) return [];

  await prisma.machine.createMany({
    data: missing.map((machineSerialNumber) => ({ machineSerialNumber })),
    skipDuplicates: true,
  });

  logger.info(
    `[MachineTelemetrySync] Created ${missing.length} new machine(s) from InSite data: ${missing.join(", ")}`,
  );

  return missing;
}

// ── Orchestration ────────────────────────────────────────────────────────────

export async function runInsiteSync(
  options: SyncOptions = {},
): Promise<SyncSummary> {
  const syncedAt = new Date(); // one timestamp for the whole run — see MachineTelemetry schema notes

  const allMachines = await fetchAllInsiteMachines();

  const requestedSet = options.machineSerialNumber
    ? new Set(options.machineSerialNumber)
    : null;

  const rawRows: RawTelemetryRow[] = [];
  const failedSerialNumbers: string[] = [];

  for (const record of allMachines) {
    if (requestedSet && !requestedSet.has(record.VIN)) continue;

    const row = mapInsiteRecordToTelemetryRow(record, syncedAt);
    if (!row) {
      failedSerialNumbers.push(record.VIN ?? "unknown");
      continue;
    }

    if (!hasValidCoordinates(row.latitude, row.longitude)) {
      failedSerialNumbers.push(row.machineSerialNumber);
      continue;
    }

    // See the header note and mapInsiteRecordToTelemetryRow's comment above
    // for why a missing/non-numeric RuntimeHours is rejected here rather
    // than silently written as 0.
    if (!isFiniteNumber(row.hmr)) {
      failedSerialNumbers.push(row.machineSerialNumber);
      continue;
    }

    rawRows.push(row);
  }

  // Looked up and attached BEFORE ensureMachinesExist/insert below, so this
  // run's own rows can never be mistaken for "the previous reading".
  const rows = await enrichRows(rawRows);

  const newlyCreatedSerialNumbers = await ensureMachinesExist(
    rows.map((row) => row.machineSerialNumber),
  );

  // Best-effort, fire-and-log — a machine newly created from InSite data
  // still gets its MachineTelemetry rows written below regardless of
  // whether SAP has an Equipment record for it or the lookup fails.
  if (newlyCreatedSerialNumbers.length > 0) {
    const equipmentSummary = await syncMachineEquipmentDetailsBatch(
      newlyCreatedSerialNumbers,
    );
    logger.info(
      `[MachineTelemetrySync] Equipment details for ${newlyCreatedSerialNumbers.length} new InSite machine(s): ${JSON.stringify(equipmentSummary)}`,
    );
  }

  for (let offset = 0; offset < rows.length; offset += DB_WRITE_BATCH_SIZE) {
    await prisma.machineTelemetry.createMany({
      data: rows.slice(offset, offset + DB_WRITE_BATCH_SIZE),
    });
  }

  const total = requestedSet ? requestedSet.size : allMachines.length;

  logger.info(
    `[MachineTelemetrySync] ${rows.length}/${total} machines synced successfully from InSite.`,
  );
  if (failedSerialNumbers.length > 0) {
    logger.error(
      `[MachineTelemetrySync] ${failedSerialNumbers.length} machine(s) failed to map: ${failedSerialNumbers.join(", ")}`,
    );
  }

  return {
    total,
    succeeded: rows.length,
    failed: failedSerialNumbers.length,
    failedSerialNumbers,
  };
}
