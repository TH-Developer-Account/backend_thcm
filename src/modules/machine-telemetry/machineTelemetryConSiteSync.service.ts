// ─────────────────────────────────────────────────────────────────────────────
// Orchestrates the daily "ask ConSite for every machine's position/HMR" sync.
//
// This is the ConSite path (see machineTelemetrySync.service.ts for how it's
// combined with the C4C/InSite path). The reason for using ConSite at all:
// it returns every machine in a handful of bulk, paginated calls
// (consiteMachineInfo.service.ts) instead of one call per machine, which is
// what the C4C path still has to do — so ConSite machines are routed here
// specifically to cut outbound call volume.
//
// Flow: fetch every machine ConSite knows about → map to TelemetryRow →
// attach dailyOperationHrs via one batched previous-reading lookup →
// ensure every identified serial number has a Machine row (FK safety —
// ConSite can know about a pin that hasn't been imported yet) and is
// flagged isConsiteMachine: true → batch-write into MachineTelemetry →
// log + return a summary.
//
// Kept the same SyncOptions/SyncSummary shape as the C4C sync deliberately,
// so machineTelemetrySync.service.ts can treat both paths interchangeably.
// ─────────────────────────────────────────────────────────────────────────────

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import {
  fetchAllConSiteMachines,
  ConSiteMachineRecord,
} from "./consiteMachineInfo.service";
import {
  computeDailyOperationHrs,
  getPreviousReadingMap,
} from "./utils/dailyOperation";
import { resolvePincodeFromBoundary } from "./utils/pincodeResolver";
import { hasValidCoordinates } from "./utils/coordinates";
import { parseConSiteOperationDate } from "./utils/reportedDate";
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
  // instead of every machine ConSite returns — used for targeted test
  // runs, same meaning as it had for the old C4C sync. Note this now
  // filters ConSite's single bulk response rather than limiting which
  // machines get called, since there's no more per-machine call to skip.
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
// dailyOperationHrs, readingGapDays, and pincode aren't known yet at this
// stage — the first two depend on each machine's previous reading (one
// batched query after every record has been mapped), and pincode is
// resolved via point-in-polygon just after. See enrichRows below.

type RawTelemetryRow = Omit<
  TelemetryRow,
  "dailyOperationHrs" | "readingGapDays" | "pincode"
>;

function mapConSiteRecordToTelemetryRow(
  record: ConSiteMachineRecord,
  syncedAt: Date,
): RawTelemetryRow | null {
  if (!record.pin) return null;

  // operationDate: stored as-is, not parsed — see the operationDate
  // comment on the MachineTelemetry model for why. ConSite doesn't
  // guarantee every record has one, so an empty value is stored as null
  // rather than an empty string.
  const operationDate = record.operationTmDate || null;

  // lastReportedAt: ALWAYS resolved (never left null) — falls back to
  // this run's syncedAt only when operationDate is missing or in an
  // unrecognized format. Feeds dailyOperationHrs' gap/plausibility check
  // in enrichRows below; see utils/dailyOperation.ts and
  // utils/reportedDate.ts.
  const lastReportedAt = parseConSiteOperationDate(operationDate) ?? syncedAt;

  return {
    machineSerialNumber: record.pin,
    latitude: Number(record.lat),
    longitude: Number(record.lon),
    hmr: Number(record.operationTm) || 0,
    operationDate,
    lastReportedAt,
    syncedAt,
  };
}

// ── Row enrichment (dailyOperationHrs + pincode) ────────────────────────────
//
// dailyOperationHrs: one batched lookup for every machine in this run, then
// a pure per-row diff — see utils/dailyOperation.ts for why this has to
// happen before any of this run's rows are inserted.
//
// pincode: pure, synchronous, in-memory point-in-polygon against the
// boundary dataset — no DB round trip needed, so it's just folded into the
// same per-row map as the dailyOperationHrs diff.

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

// ── Machine existence + classification ──────────────────────────────────────
//
// MachineTelemetry.machineSerialNumber is FK'd to Machine. ConSite can
// return a pin that hasn't been imported into Machine yet (e.g. a newly
// delivered unit) — create a bare Machine row for it first, same
// skipDuplicates-upsert pattern as scripts/importMachines.ts.
//
// Also sets isConsiteMachine: true for every one of these serial numbers,
// new or pre-existing. ConSite actually returning live data for a machine
// is stronger, more current evidence of its telematics source than the
// one-time serial-number-substring heuristic in
// machineTelematicsClassifier.ts/scripts/classifyMachineTelematicsSource.ts
// — so a live ConSite fetch result corrects a stale, wrong, or never-run
// classification, rather than leaving that solely to the classifier
// script. The update is conditioned on isConsiteMachine not already being
// true, so a machine that's already correctly flagged costs no write.

// Returns the serial numbers actually created this call, so the caller
// can run the (separate, best-effort) Equipment OData lookup only for
// machines that are genuinely new — not re-check every machine on every
// sync run.
async function ensureMachinesClassifiedAsConsite(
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

  if (missing.length > 0) {
    await prisma.machine.createMany({
      data: missing.map((machineSerialNumber) => ({
        machineSerialNumber,
        isConsiteMachine: true,
      })),
      skipDuplicates: true,
    });

    logger.info(
      `[MachineTelemetrySync] Created ${missing.length} new machine(s) from ConSite data: ${missing.join(", ")}`,
    );
  }

  const { count: reclassifiedCount } = await prisma.machine.updateMany({
    where: {
      machineSerialNumber: { in: machineSerialNumbers },
      isConsiteMachine: { not: true },
    },
    data: { isConsiteMachine: true },
  });

  if (reclassifiedCount > 0) {
    logger.info(
      `[MachineTelemetrySync] Marked ${reclassifiedCount} existing machine(s) as ConSite (isConsiteMachine) based on live ConSite data.`,
    );
  }

  return missing;
}

// ── Orchestration ────────────────────────────────────────────────────────────

export async function runConSiteSync(
  options: SyncOptions = {},
): Promise<SyncSummary> {
  const syncedAt = new Date(); // one timestamp for the whole run — see MachineTelemetry schema notes

  const allMachines = await fetchAllConSiteMachines();

  const requestedSet = options.machineSerialNumber
    ? new Set(options.machineSerialNumber)
    : null;

  const rawRows: RawTelemetryRow[] = [];
  const failedSerialNumbers: string[] = [];
  // Every serial number ConSite actually returned a record for — tracked
  // separately from rows/failedSerialNumbers because classification
  // (isConsiteMachine) is a question of data source, not of whether
  // today's reading happened to pass coordinate validation. A machine
  // with temporarily bad coordinates is still a ConSite machine.
  const identifiedSerialNumbers: string[] = [];

  for (const record of allMachines) {
    if (requestedSet && !requestedSet.has(record.pin)) continue;

    const row = mapConSiteRecordToTelemetryRow(record, syncedAt);
    if (!row) {
      failedSerialNumbers.push(record.pin ?? record.serialNo ?? "unknown");
      continue;
    }

    identifiedSerialNumbers.push(row.machineSerialNumber);

    // Checked here, not left for enrichRows to discover — a NaN here
    // would otherwise throw out of enrichRows' single batch .map() and
    // take every other machine's already-mapped data down with it, same
    // failure mode as the C4C path.
    if (!hasValidCoordinates(row.latitude, row.longitude)) {
      failedSerialNumbers.push(row.machineSerialNumber);
      continue;
    }

    rawRows.push(row);
  }

  // Looked up and attached BEFORE ensureMachinesClassifiedAsConsite/insert
  // below, so this run's own rows can never be mistaken for "the previous
  // reading".
  const rows = await enrichRows(rawRows);

  const newlyCreatedSerialNumbers = await ensureMachinesClassifiedAsConsite(
    identifiedSerialNumbers,
  );

  // Best-effort, fire-and-log — a machine newly created from ConSite data
  // still gets its MachineTelemetry rows written below regardless of
  // whether SAP has an Equipment record for it or the lookup fails.
  if (newlyCreatedSerialNumbers.length > 0) {
    const equipmentSummary = await syncMachineEquipmentDetailsBatch(
      newlyCreatedSerialNumbers,
    );
    logger.info(
      `[MachineTelemetrySync] Equipment details for ${newlyCreatedSerialNumbers.length} new ConSite machine(s): ${JSON.stringify(equipmentSummary)}`,
    );
  }

  for (let offset = 0; offset < rows.length; offset += DB_WRITE_BATCH_SIZE) {
    await prisma.machineTelemetry.createMany({
      data: rows.slice(offset, offset + DB_WRITE_BATCH_SIZE),
    });
  }

  const total = requestedSet ? requestedSet.size : allMachines.length;

  logger.info(
    `[MachineTelemetrySync] ${rows.length}/${total} machines synced successfully from ConSite.`,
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
