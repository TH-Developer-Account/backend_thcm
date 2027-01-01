// modules/machine-telemetry/machineTelemetryDashboard.service.ts
//
// Read-only query layer for the FE dashboards (fleet map, utilization
// trends, data health, BP analytics). Deliberately separate from the
// machineTelemetry*Sync.service.ts files — those own WRITING rows during
// the daily sync; this module only ever READS what's already there. Same
// split in spirit as machineBillingSync.service.ts (write) vs a future
// machine-billing report service (read).
//
// Telemetry is only ever synced for isKeyAccount: true machines (see
// machineTelemetrySync.service.ts) — every query below is implicitly
// scoped to that population already, since a non-key-account machine
// simply has no MachineTelemetry rows to find. getDataHealth's
// neverReported/classificationCoverage queries make this explicit since
// they query Machine directly rather than via MachineTelemetry. The one
// exception is the Business Partner analytics functions (section 5) —
// see their own comment for why they're deliberately NOT isKeyAccount-scoped.

import { Prisma } from "../../prisma/generated/prisma/client";
import { prisma } from "@shared/config/prisma";
// ASSUMPTION — unverified: this repo's other cross-module imports use
// @shared/@auth/@modules aliases (e.g. mobilityActivities.service.ts is
// imported elsewhere as "@modules/mobility/mobilityActivities.service"),
// but businessPartnerDashboard.service.ts lives under kernel/, not
// modules/, and I haven't seen a confirmed "@kernel" alias anywhere in
// the files I've read. Check this path against your tsconfig
// paths/baseUrl before this compiles — it may need to be a relative
// "../../../kernel/business-partner/businessPartnerDashboard.service"
// instead.
import { getActivitiesForBusinessPartner } from "@kernel/business-partner/businessPartnerDashboard.service";
// MachineStatus/resolveMachineStatus/MACHINE_WITH_LATEST_TELEMETRY_FROM/
// DEFAULT_STALE_THRESHOLD_DAYS used to be defined locally in this file
// (section 4 below). Moved to shared/utils/machineStatus.ts so
// kernel/business-partner's getMachinesForBusinessPartner can use the same
// classification rule without this module depending on kernel for it, or
// kernel depending back on this module (see that file's own header
// comment). Nothing in this file's own behavior changes — every call site
// below is unchanged, only the import source moved.
import {
  DEFAULT_STALE_THRESHOLD_DAYS,
  MACHINE_STATUSES,
  MACHINE_WITH_LATEST_TELEMETRY_FROM,
  resolveMachineStatus,
  type MachineStatus,
} from "@shared/utils/machineStatus";

// ── Shared: latest MachineTelemetry row per machine ─────────────────────────
//
// Both the fleet-map and data-health endpoints need "the most recent
// reading for each machine." Originally a two-query groupBy+OR dance, but
// that blew the stack in Prisma's query-engine once the OR array (one
// branch per machine with telemetry) got large — Prisma's SQL renderer
// walks it recursively, one frame per branch. DISTINCT ON does the same
// job as one query, with no per-machine branching at all.
//
// DISTINCT ON always returns exactly one row per machineSerialNumber by
// construction, so there's no separate "more than one row at the same
// syncedAt" case to detect or log here. The old version warned on that
// (the historical duplicate-sync-run symptom — see dailySyncGuard.ts and
// workers/index.ts's isUnfilteredDailyRun guard); that guard already
// prevents the duplicate runs that caused it, so this trades away an
// early-warning log line, not correctness. The `id DESC` tiebreaker below
// only makes which row DISTINCT ON keeps deterministic if that ever
// recurs — it doesn't resurrect the old warning.
//
// Only reads the Machine columns this module's mappers actually use
// (modelName, plant, custCode, siteLocation, isKeyAccount) — the previous
// Prisma include also pulled in the Machine → MachineModel relation via
// `model: true`, which nothing here ever read (every mapper uses the
// plain `modelName` field, not `model.name`).

type TelemetryRowWithMachine = {
  machineSerialNumber: string;
  syncedAt: Date;
  latitude: Prisma.Decimal;
  longitude: Prisma.Decimal;
  hmr: Prisma.Decimal;
  pincode: string | null;
  dailyOperationHrs: Prisma.Decimal | null;
  lastReportedAt: Date | null;
  readingGapDays: number | null;
  machine: {
    modelName: string | null;
    plant: string | null;
    custCode: string | null;
    siteLocation: string | null;
    isKeyAccount: boolean;
  };
};

// Raw shape $queryRaw returns: MachineTelemetry's own columns (via mt.*)
// plus the aliased Machine columns pulled in by the join.
// NOTE: assumes MachineTelemetry has an `id` column (used only as an
// ORDER BY tiebreaker below) — matches this codebase's usual PK
// convention, but worth a quick check against the actual model if this
// doesn't compile.
type RawTelemetryRow = {
  id: string;
  machineSerialNumber: string;
  syncedAt: Date;
  latitude: Prisma.Decimal;
  longitude: Prisma.Decimal;
  hmr: Prisma.Decimal;
  pincode: string | null;
  dailyOperationHrs: Prisma.Decimal | null;
  lastReportedAt: Date | null;
  readingGapDays: number | null;
  machineModelName: string | null;
  machinePlant: string | null;
  machineCustCode: string | null;
  machineSiteLocation: string | null;
  machineIsKeyAccount: boolean;
};

function mapRawRowToTelemetryRow(
  row: RawTelemetryRow,
): TelemetryRowWithMachine {
  return {
    machineSerialNumber: row.machineSerialNumber,
    syncedAt: row.syncedAt,
    latitude: row.latitude,
    longitude: row.longitude,
    hmr: row.hmr,
    pincode: row.pincode,
    dailyOperationHrs: row.dailyOperationHrs,
    lastReportedAt: row.lastReportedAt,
    readingGapDays: row.readingGapDays,
    machine: {
      modelName: row.machineModelName,
      plant: row.machinePlant,
      custCode: row.machineCustCode,
      siteLocation: row.machineSiteLocation,
      isKeyAccount: row.machineIsKeyAccount,
    },
  };
}

// additionalWhere is a raw SQL fragment ANDed into the query (e.g. Machine
// column filters for the fleet-map endpoint) — omit it for "every machine
// with telemetry" (data health's case).
async function getLatestTelemetryRows(
  additionalWhere?: Prisma.Sql,
): Promise<TelemetryRowWithMachine[]> {
  const whereClause = additionalWhere
    ? Prisma.sql`WHERE ${additionalWhere}`
    : Prisma.empty;

  const rows = await prisma.$queryRaw<RawTelemetryRow[]>`
    SELECT DISTINCT ON (mt."machineSerialNumber")
      mt.*,
      m."modelName"    AS "machineModelName",
      m."plant"        AS "machinePlant",
      m."custCode"     AS "machineCustCode",
      m."siteLocation" AS "machineSiteLocation",
      m."isKeyAccount" AS "machineIsKeyAccount"
    FROM "MachineTelemetry" mt
    JOIN "Machine" m ON m."machineSerialNumber" = mt."machineSerialNumber"
    ${whereClause}
    ORDER BY mt."machineSerialNumber", mt."syncedAt" DESC, mt."id" DESC
  `;

  return rows.map(mapRawRowToTelemetryRow);
}

// ── 1. Fleet map ─────────────────────────────────────────────────────────

// Single source of truth for the three classification values — the
// validation layer imports FLEET_CLASSIFICATIONS/FleetClassification from
// here rather than redeclaring its own copy, so a future 4th value (or a
// rename) only needs changing in one place.
export const FLEET_CLASSIFICATIONS = [
  "consite",
  "insite",
  "unclassified",
] as const;
export type FleetClassification = (typeof FLEET_CLASSIFICATIONS)[number];

export type FleetLocationFilters = {
  plant?: string;
  isKeyAccount?: boolean;
  modelIds?: string[];
  classifications?: FleetClassification[];
  // custCode, not a resolved customer name — see getFleetCustomerOptions'
  // comment for why there's no clean BusinessPartner join to filter on
  // instead.
  custCodes?: string[];
  machineSerialNumber?: string;
};

export type FleetLocationRow = {
  machineSerialNumber: string;
  modelName: string | null;
  plant: string | null;
  custCode: string | null;
  siteLocation: string | null;
  isKeyAccount: boolean;
  latitude: number;
  longitude: number;
  pincode: string | null;
  hmr: number;
  dailyOperationHrs: number | null;
  lastReportedAt: Date | null;
  readingGapDays: number | null;
};

// Options for the Fleet Map's model dropdown — only models that actually
// have at least one pinnable machine (isKeyAccount + has reported), so the
// list doesn't include every model TH has ever sold. `some: {...}` on the
// relation compiles to an EXISTS subquery, same reasoning as
// getFleetMachineList — no per-row branching, no scaling risk.
export type FleetModelOption = {
  modelId: string;
  modelName: string;
};

export async function getFleetModelOptions(): Promise<FleetModelOption[]> {
  const models = await prisma.machineModel.findMany({
    where: {
      machines: {
        some: { isKeyAccount: true, telemetry: { some: {} } },
      },
    },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });

  return models.map((model) => ({ modelId: model.id, modelName: model.name }));
}

// Options for the Fleet Map's customer dropdown. There's no clean
// human-readable name to show here: Machine.custCode is a raw SAP/C4C
// code, and Machine.customerId isn't a declared Prisma relation to
// BusinessPartner (no @relation on either side, no FK), so a join from
// customerId to BusinessPartner.bpName can't be trusted to actually match
// the right row. custCode is the only customer-ish field guaranteed
// populated when a machine has been synced, so it's both the filter value
// and the display label for now — confirmed with the team as acceptable
// until customerId is a real, enforced relation.
export type FleetCustomerOption = {
  custCode: string;
};

export async function getFleetCustomerOptions(): Promise<
  FleetCustomerOption[]
> {
  const machines = await prisma.machine.findMany({
    where: {
      isKeyAccount: true,
      telemetry: { some: {} },
      custCode: { not: null },
    },
    select: { custCode: true },
    distinct: ["custCode"],
    orderBy: { custCode: "asc" },
  });

  return machines.map((machine) => ({ custCode: machine.custCode as string }));
}

// classifications -> isConsiteMachine IN (true/false/null) condition.
// Built as an OR of the selected branches rather than a single IN(...),
// since one of the three options means "IS NULL", which plain IN can't
// express. Skipped entirely (same as "all machines") when every option is
// selected — equivalent to no filter, and avoids an always-true OR chain.
// resolveActiveClassifications is split out so a future second caller
// (there was briefly one — a Prisma query-object version for
// getFleetMachineList — removed once Utilization's filters were scoped
// down to just serial number + date range) doesn't have to redo the
// dedupe/early-exit logic.
function resolveActiveClassifications(
  classifications: FleetClassification[] | undefined,
): FleetClassification[] | undefined {
  if (!classifications || classifications.length === 0) return undefined;
  const unique = [...new Set(classifications)];
  return unique.length === 3 ? undefined : unique;
}

function buildClassificationCondition(
  classifications: FleetClassification[],
): Prisma.Sql | undefined {
  const active = resolveActiveClassifications(classifications);
  if (!active) return undefined;

  const branches = active.map((classification) => {
    if (classification === "consite")
      return Prisma.sql`m."isConsiteMachine" = true`;
    if (classification === "insite")
      return Prisma.sql`m."isConsiteMachine" = false`;
    return Prisma.sql`m."isConsiteMachine" IS NULL`;
  });

  return Prisma.sql`(${Prisma.join(branches, " OR ")})`;
}

export async function getFleetLocations(
  filters: FleetLocationFilters = {},
): Promise<FleetLocationRow[]> {
  // Machine, not MachineTelemetry, is where plant/isKeyAccount/modelId/
  // custCode/isConsiteMachine live — each present filter becomes one
  // ANDed condition on the joined "m" alias inside getLatestTelemetryRows'
  // query. machineSerialNumber is the one exception: it's on the
  // telemetry row itself ("mt"), not Machine. Only machines that have
  // actually reported end up in the result (the join requires a
  // MachineTelemetry row to exist), matching the "only machines with
  // telemetry" scope agreed for this endpoint.
  const conditions: Prisma.Sql[] = [];
  if (filters.plant) {
    conditions.push(Prisma.sql`m."plant" = ${filters.plant}`);
  }
  if (filters.isKeyAccount !== undefined) {
    conditions.push(Prisma.sql`m."isKeyAccount" = ${filters.isKeyAccount}`);
  }
  if (filters.modelIds && filters.modelIds.length > 0) {
    conditions.push(
      Prisma.sql`m."modelId" IN (${Prisma.join(filters.modelIds)})`,
    );
  }
  if (filters.classifications && filters.classifications.length > 0) {
    const classificationCondition = buildClassificationCondition(
      filters.classifications,
    );
    if (classificationCondition) conditions.push(classificationCondition);
  }
  if (filters.custCodes && filters.custCodes.length > 0) {
    conditions.push(
      Prisma.sql`m."custCode" IN (${Prisma.join(filters.custCodes)})`,
    );
  }
  if (filters.machineSerialNumber) {
    conditions.push(
      Prisma.sql`mt."machineSerialNumber" = ${filters.machineSerialNumber}`,
    );
  }

  const rows = await getLatestTelemetryRows(
    conditions.length > 0 ? Prisma.join(conditions, " AND ") : undefined,
  );

  return rows.map(mapToFleetLocationRow);
}

function mapToFleetLocationRow(row: TelemetryRowWithMachine): FleetLocationRow {
  return {
    machineSerialNumber: row.machineSerialNumber,
    modelName: row.machine.modelName,
    plant: row.machine.plant,
    custCode: row.machine.custCode,
    siteLocation: row.machine.siteLocation,
    isKeyAccount: row.machine.isKeyAccount,
    latitude: row.latitude.toNumber(),
    longitude: row.longitude.toNumber(),
    pincode: row.pincode,
    hmr: row.hmr.toNumber(),
    dailyOperationHrs: row.dailyOperationHrs?.toNumber() ?? null,
    lastReportedAt: row.lastReportedAt,
    readingGapDays: row.readingGapDays,
  };
}

// ── 1b. Fleet machine list (for pickers) ────────────────────────────────
//
// Just enough to populate a "compare these machines" picker — not the
// full fleet-locations payload (lat/long, hmr, pincode, etc.), which a
// picker never reads. Deliberately Prisma, not raw SQL: unlike "latest
// row per machine," there's no per-row ambiguity to resolve here —
// modelName lives on Machine itself, constant regardless of which
// telemetry row you'd pick. `telemetry: { some: {} }` compiles to a plain
// EXISTS subquery, not a per-row branch, so it doesn't carry the same
// scaling risk getLatestTelemetryRows' old OR-array version did.

export type FleetMachineListItem = {
  machineSerialNumber: string;
  modelName: string | null;
};

export async function getFleetMachineList(): Promise<FleetMachineListItem[]> {
  return prisma.machine.findMany({
    where: {
      isKeyAccount: true,
      telemetry: { some: {} },
    },
    select: { machineSerialNumber: true, modelName: true },
    orderBy: { machineSerialNumber: "asc" },
  });
}

// ── 2. Utilization trends ───────────────────────────────────────────────

export type UtilizationFilters = {
  dateFrom: Date;
  dateTo: Date;
  machineSerialNumbers?: string[];
};

export type UtilizationSeriesPoint = {
  date: string; // "YYYY-MM-DD", from lastReportedAt, falling back to syncedAt
  dailyOperationHrs: number | null;
  hmr: number;
};

export type MachineUtilization = {
  machineSerialNumber: string;
  modelName: string | null;
  series: UtilizationSeriesPoint[];
};

export async function getUtilizationTrends(
  filters: UtilizationFilters,
): Promise<MachineUtilization[]> {
  // Effective-date fallback: lastReportedAt when present (the resolved
  // date the dailyOperationHrs gap/plausibility math is itself keyed on —
  // see utils/dailyOperation.ts), syncedAt (the sync-run timestamp) when
  // it isn't — same fallback getDataHealth's staleMachines already uses,
  // not a new one invented for this endpoint. Needed because
  // lastReportedAt is null across current data, which an earlier,
  // stricter `lastReportedAt: { not: null }` filter excluded entirely,
  // returning nothing.
  //
  // Two fixed OR branches, not one per row/machine — nothing like the
  // earlier groupBy+OR stack overflow; that one scaled with data volume,
  // this doesn't.
  const rows = await prisma.machineTelemetry.findMany({
    where: {
      OR: [
        { lastReportedAt: { gte: filters.dateFrom, lte: filters.dateTo } },
        {
          lastReportedAt: null,
          syncedAt: { gte: filters.dateFrom, lte: filters.dateTo },
        },
      ],
      ...(filters.machineSerialNumbers && {
        machineSerialNumber: { in: filters.machineSerialNumbers },
      }),
    },
    include: { machine: { select: { modelName: true } } },
    orderBy: [{ machineSerialNumber: "asc" }, { syncedAt: "asc" }],
  });

  return groupRowsIntoSeries(rows);
}

function groupRowsIntoSeries(
  rows: Array<
    Prisma.MachineTelemetryGetPayload<{
      include: { machine: { select: { modelName: true } } };
    }>
  >,
): MachineUtilization[] {
  const seriesByMachine = new Map<string, MachineUtilization>();

  for (const row of rows) {
    let entry = seriesByMachine.get(row.machineSerialNumber);
    if (!entry) {
      entry = {
        machineSerialNumber: row.machineSerialNumber,
        modelName: row.machine.modelName,
        series: [],
      };
      seriesByMachine.set(row.machineSerialNumber, entry);
    }

    entry.series.push({
      // Same fallback as the query's own filter above — lastReportedAt
      // when present, syncedAt when it isn't. Always one or the other:
      // syncedAt is set at write time and never null.
      date: (row.lastReportedAt ?? row.syncedAt).toISOString().slice(0, 10),
      dailyOperationHrs: row.dailyOperationHrs?.toNumber() ?? null,
      hmr: row.hmr.toNumber(),
    });
  }

  return [...seriesByMachine.values()];
}

// ── 3. Data health ──────────────────────────────────────────────────────

export type StaleMachine = {
  machineSerialNumber: string;
  modelName: string | null;
  plant: string | null;
  lastReportedAt: Date;
  readingGapDays: number | null;
};

export type NeverReportedMachine = {
  machineSerialNumber: string;
  modelName: string | null;
  plant: string | null;
};

export type ClassificationCoverage = {
  consite: number;
  insite: number;
  unclassified: number;
};

export type DataHealthResult = {
  staleMachines: StaleMachine[];
  neverReported: NeverReportedMachine[];
  classificationCoverage: ClassificationCoverage;
};

export async function getDataHealth(
  now: Date = new Date(),
  staleThresholdDays: number = DEFAULT_STALE_THRESHOLD_DAYS,
): Promise<DataHealthResult> {
  const staleCutoff = new Date(now);
  staleCutoff.setDate(staleCutoff.getDate() - staleThresholdDays);

  const [latestRows, neverReported, classificationCoverage] = await Promise.all(
    [
      getLatestTelemetryRows(),
      getNeverReportedMachines(),
      getClassificationCoverage(),
    ],
  );

  const staleMachines = latestRows
    .map((row) => ({
      machineSerialNumber: row.machineSerialNumber,
      modelName: row.machine.modelName,
      plant: row.machine.plant,
      // Same fallback utils/dailyOperation.ts uses: lastReportedAt is the
      // real reporting date when we have it, syncedAt (the sync-run
      // timestamp) when we don't — never guessed, never left undefined.
      lastReportedAt: row.lastReportedAt ?? row.syncedAt,
      readingGapDays: row.readingGapDays,
    }))
    .filter((machine) => machine.lastReportedAt < staleCutoff);

  return { staleMachines, neverReported, classificationCoverage };
}

async function getNeverReportedMachines(): Promise<NeverReportedMachine[]> {
  // Only isKeyAccount machines are ever candidates for a sync run (see
  // machineTelemetrySync.service.ts) — a non-key-account machine having
  // zero telemetry rows is expected, not a data-health problem, so it's
  // excluded here rather than flagged.
  //
  // telemetry: { none: {} } compiles to a NOT EXISTS subquery — same
  // reasoning as getFleetModelOptions' `some: {...}` above. This used to
  // collect every distinct machineSerialNumber with telemetry into an array
  // and pass it as a notIn filter instead: one bind parameter per machine,
  // which blew past Postgres's 65,535-parameter-per-query limit once the
  // telemetry table's distinct-machine count grew large enough
  // ("the query parameter limit supported by your database is exceeded").
  // NOT EXISTS has no such ceiling, so there's nothing left to outgrow.
  return prisma.machine.findMany({
    where: {
      isKeyAccount: true,
      telemetry: { none: {} },
    },
    select: { machineSerialNumber: true, modelName: true, plant: true },
  });
}

async function getClassificationCoverage(): Promise<ClassificationCoverage> {
  // Scoped to isKeyAccount machines for the same reason as
  // getNeverReportedMachines — classifying a machine that will never be
  // synced isn't a coverage gap worth surfacing here.
  const groups = await prisma.machine.groupBy({
    by: ["isConsiteMachine"],
    where: { isKeyAccount: true },
    _count: { _all: true },
  });

  const coverage: ClassificationCoverage = {
    consite: 0,
    insite: 0,
    unclassified: 0,
  };

  for (const group of groups) {
    if (group.isConsiteMachine === true) coverage.consite = group._count._all;
    else if (group.isConsiteMachine === false)
      coverage.insite = group._count._all;
    else coverage.unclassified = group._count._all;
  }

  return coverage;
}

// ── 4. Machine directory + detail ───────────────────────────────────────
//
// A paginated, filterable listing over the same isKeyAccount population
// as the rest of this module, with a derived status (healthy/stale/
// never_reported) that replaces DataHealthSummary's old separate
// Stale-machines/Never-reported tables — one filterable column instead of
// two disconnected lists covering the same underlying population.
//
// MACHINE_STATUSES/MachineStatus/resolveMachineStatus/
// MACHINE_WITH_LATEST_TELEMETRY_FROM now come from
// @shared/utils/machineStatus (see this file's top-of-file import comment)
// — re-exported here too so existing importers of this module
// (MachineDirectoryFilters consumers, etc.) don't all need updating to a
// new import path in the same change.
export { MACHINE_STATUSES, type MachineStatus };

export type MachineDirectoryFilters = {
  custCodes?: string[];
  classifications?: FleetClassification[];
  statuses?: MachineStatus[];
  modelIds?: string[];
  page?: number; // 1-based, default 1
  pageSize?: number; // default DEFAULT_DIRECTORY_PAGE_SIZE
};

export type MachineDirectoryRow = {
  machineSerialNumber: string;
  modelName: string | null;
  custCode: string | null;
  isConsiteMachine: boolean | null;
  plant: string | null;
  lastReportedAt: Date | null;
  readingGapDays: number | null;
  status: MachineStatus;
};

export type MachineDirectoryResult = {
  rows: MachineDirectoryRow[];
  total: number;
  page: number;
  pageSize: number;
};

const DEFAULT_DIRECTORY_PAGE_SIZE = 20;

type RawMachineDirectoryRow = {
  machineSerialNumber: string;
  modelName: string | null;
  custCode: string | null;
  isConsiteMachine: boolean | null;
  plant: string | null;
  lastReportedAt: Date | null;
  // NULL only when the LATERAL join found no MachineTelemetry row at all —
  // the never-reported signal. Selected even though resolveMachineStatus
  // falls back to it rather than lastReportedAt, specifically so that
  // fallback is reachable: lastReportedAt alone can't distinguish "no
  // telemetry row" from "has a row but lastReportedAt is null on it."
  syncedAt: Date | null;
  readingGapDays: number | null;
};

// statuses -> SQL condition, same "resolve active / skip if all selected"
// shape as resolveActiveClassifications, but status isn't a plain Machine
// column — it's derived from the LATERAL-joined latest-telemetry columns,
// so each branch needs the stale cutoff too.
function buildStatusCondition(
  statuses: MachineStatus[] | undefined,
  staleCutoff: Date,
): Prisma.Sql | undefined {
  if (!statuses || statuses.length === 0) return undefined;
  const active = [...new Set(statuses)];
  if (active.length === MACHINE_STATUSES.length) return undefined;

  const branches = active.map((status) => {
    if (status === "never_reported") {
      return Prisma.sql`latest."syncedAt" IS NULL`;
    }
    if (status === "stale") {
      return Prisma.sql`latest."syncedAt" IS NOT NULL AND COALESCE(latest."lastReportedAt", latest."syncedAt") < ${staleCutoff}`;
    }
    return Prisma.sql`latest."syncedAt" IS NOT NULL AND COALESCE(latest."lastReportedAt", latest."syncedAt") >= ${staleCutoff}`;
  });

  return Prisma.sql`(${Prisma.join(branches, " OR ")})`;
}

export async function getMachineDirectory(
  filters: MachineDirectoryFilters = {},
  now: Date = new Date(),
  staleThresholdDays: number = DEFAULT_STALE_THRESHOLD_DAYS,
): Promise<MachineDirectoryResult> {
  const page = filters.page && filters.page > 0 ? filters.page : 1;
  const pageSize =
    filters.pageSize && filters.pageSize > 0
      ? filters.pageSize
      : DEFAULT_DIRECTORY_PAGE_SIZE;

  const staleCutoff = new Date(now);
  staleCutoff.setDate(staleCutoff.getDate() - staleThresholdDays);

  const conditions: Prisma.Sql[] = [Prisma.sql`m."isKeyAccount" = true`];
  if (filters.custCodes && filters.custCodes.length > 0) {
    conditions.push(
      Prisma.sql`m."custCode" IN (${Prisma.join(filters.custCodes)})`,
    );
  }
  if (filters.modelIds && filters.modelIds.length > 0) {
    conditions.push(
      Prisma.sql`m."modelId" IN (${Prisma.join(filters.modelIds)})`,
    );
  }
  if (filters.classifications && filters.classifications.length > 0) {
    const classificationCondition = buildClassificationCondition(
      filters.classifications,
    );
    if (classificationCondition) conditions.push(classificationCondition);
  }
  const statusCondition = buildStatusCondition(filters.statuses, staleCutoff);
  if (statusCondition) conditions.push(statusCondition);

  const whereClause = Prisma.join(conditions, " AND ");

  // Two queries, not one COUNT(*) OVER() window column on the page query —
  // that trick returns zero rows (and so zero usable total) whenever the
  // requested page itself matches nothing, e.g. a stale filter combo or a
  // page number past the end. A separate COUNT is one extra round trip but
  // always correct, and both queries share the exact same FROM/JOIN/WHERE
  // via the constants above, so there's no drift risk between them.
  const [rows, countRows] = await Promise.all([
    prisma.$queryRaw<RawMachineDirectoryRow[]>`
      SELECT
        m."machineSerialNumber",
        m."modelName",
        m."custCode",
        m."isConsiteMachine",
        m."plant",
        latest."lastReportedAt",
        latest."syncedAt",
        latest."readingGapDays"
      ${MACHINE_WITH_LATEST_TELEMETRY_FROM}
      WHERE ${whereClause}
      ORDER BY m."machineSerialNumber" ASC
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    `,
    prisma.$queryRaw<{ total: bigint }[]>`
      SELECT COUNT(*) AS total
      ${MACHINE_WITH_LATEST_TELEMETRY_FROM}
      WHERE ${whereClause}
    `,
  ]);

  return {
    rows: rows.map((row) => ({
      machineSerialNumber: row.machineSerialNumber,
      modelName: row.modelName,
      custCode: row.custCode,
      isConsiteMachine: row.isConsiteMachine,
      plant: row.plant,
      lastReportedAt: row.lastReportedAt,
      readingGapDays: row.readingGapDays,
      status: resolveMachineStatus(row, staleCutoff),
    })),
    total: Number(countRows[0]?.total ?? 0),
    page,
    pageSize,
  };
}

export type MachineDetail = {
  machineSerialNumber: string;
  modelName: string | null;
  custCode: string | null;
  isConsiteMachine: boolean | null;
  isKeyAccount: boolean;
  plant: string | null;
  status: MachineStatus;
  lastReportedAt: Date | null;
  readingGapDays: number | null;
  // Split by source (gr_/in_/byd_ on Machine itself) rather than the old
  // single merged purchaseOrderNo/Date pair -- GR and ByD are now
  // genuinely separate documents on the Machine model, not one
  // "newer wins" value, so collapsing them back into one field here would
  // just reintroduce that ambiguity one layer up.
  billing: {
    gr: {
      productionOrderNo: string | null;
      orderDate: Date | null;
      goodsReceiptDate: Date | null;
      goodsReceiptValue: number | null;
    };
    in: {
      invoiceNo: string | null;
      invoiceDate: Date | null;
      invoiceValue: number | null;
    };
    byd: {
      invoiceNo: string | null;
      invoiceDate: Date | null;
      invoiceValue: number | null;
    };
  };
  // latitude/longitude/pincode come from the latest MachineTelemetry row,
  // not Machine itself — Machine only has the free-text siteLocation.
  // Null whenever the machine has never reported (no telemetry row to
  // pull them from), same case as a null lastReportedAt.
  location: {
    siteLocation: string | null;
    pincode: string | null;
    latitude: number | null;
    longitude: number | null;
  };
};

export async function getMachineDetail(
  machineSerialNumber: string,
  now: Date = new Date(),
  staleThresholdDays: number = DEFAULT_STALE_THRESHOLD_DAYS,
): Promise<MachineDetail | null> {
  const machine = await prisma.machine.findUnique({
    where: { machineSerialNumber },
    select: {
      machineSerialNumber: true,
      modelName: true,
      custCode: true,
      isConsiteMachine: true,
      isKeyAccount: true,
      plant: true,
      siteLocation: true,
      gr_productionOrderNo: true,
      gr_orderDate: true,
      gr_goodsReceiptDate: true,
      gr_goodsReceiptValue: true,
      in_invoiceNo: true,
      in_invoiceDate: true,
      in_invoiceValue: true,
      byd_invoiceNo: true,
      byd_invoiceDate: true,
      byd_invoiceValue: true,
    },
  });
  if (!machine) return null;

  // A single known serial number, not "every machine" — DISTINCT ON / a
  // LATERAL join buys nothing here that a plain findFirst + orderBy
  // doesn't already give, so this intentionally doesn't reuse
  // getLatestTelemetryRows (that query's whole reason to exist is
  // resolving "latest row" for many machines in one round trip).
  const latest = await prisma.machineTelemetry.findFirst({
    where: { machineSerialNumber },
    orderBy: [{ syncedAt: "desc" }, { id: "desc" }],
    select: {
      lastReportedAt: true,
      syncedAt: true,
      readingGapDays: true,
      latitude: true,
      longitude: true,
      pincode: true,
    },
  });

  const staleCutoff = new Date(now);
  staleCutoff.setDate(staleCutoff.getDate() - staleThresholdDays);

  const latestForStatus = {
    syncedAt: latest?.syncedAt ?? null,
    lastReportedAt: latest?.lastReportedAt ?? null,
  };

  return {
    machineSerialNumber: machine.machineSerialNumber,
    modelName: machine.modelName,
    custCode: machine.custCode,
    isConsiteMachine: machine.isConsiteMachine,
    isKeyAccount: machine.isKeyAccount,
    plant: machine.plant,
    status: resolveMachineStatus(latestForStatus, staleCutoff),
    lastReportedAt: latest ? (latest.lastReportedAt ?? latest.syncedAt) : null,
    readingGapDays: latest?.readingGapDays ?? null,
    billing: {
      gr: {
        productionOrderNo: machine.gr_productionOrderNo,
        orderDate: machine.gr_orderDate,
        goodsReceiptDate: machine.gr_goodsReceiptDate,
        goodsReceiptValue: machine.gr_goodsReceiptValue,
      },
      in: {
        invoiceNo: machine.in_invoiceNo,
        invoiceDate: machine.in_invoiceDate,
        invoiceValue: machine.in_invoiceValue,
      },
      byd: {
        invoiceNo: machine.byd_invoiceNo,
        invoiceDate: machine.byd_invoiceDate,
        invoiceValue: machine.byd_invoiceValue,
      },
    },
    location: {
      siteLocation: machine.siteLocation,
      pincode: latest?.pincode ?? null,
      latitude: latest?.latitude?.toNumber() ?? null,
      longitude: latest?.longitude?.toNumber() ?? null,
    },
  };
}

// ── 5. Business Partner analytics ───────────────────────────────────────
//
// Two independent reads for the BP Analytics page, deliberately NOT one
// combined endpoint anymore:
//   - getBusinessPartnerMachineAnalytics: KPIs + model breakdown + usage
//     trend. Pure DB reads (MACHINE_WITH_LATEST_TELEMETRY_FROM +
//     resolveMachineStatus, now from @shared/utils/machineStatus — same
//     healthy/stale/never_reported definition the directory and detail
//     endpoints already use), so this resolves quickly.
//   - getBusinessPartnerActivityAnalytics: activity-status breakdown via
//     getActivitiesForBusinessPartner (kernel/business-partner) — a live
//     call to Mobility, paginated through in full (that function returns
//     one page; a status breakdown needs every page in the window). This
//     can take noticeably longer than the DB-only side above.
//
// These used to be one getBusinessPartnerAnalytics() that Promise.all'd
// both sides and returned once everything resolved — meaning the KPI
// tiles and model-breakdown donut were held up by however long Mobility
// took, even though neither depends on it. Split so the BP Analytics
// page's Machines accordion can render as soon as the DB side responds,
// independent of the Activities accordion/donut waiting on Mobility —
// same reasoning DataHealthPage's own header comment gives for not
// gating its tiles and listing behind one combined query.
//
// Machine -> BusinessPartner scoping: m."customerId" = businessPartnerId,
// a plain string match (confirmed in businessPartnerDashboard.service.ts's
// own header comment — not a code to resolve, no join table).
//
// Deliberately NOT isKeyAccount-scoped, unlike every other query in this
// file: getMachinesForBusinessPartner (the existing BPMachines table this
// page sits above) shows ALL of a BP's machines regardless of
// isKeyAccount, and this page's "Total machines" KPI should match that
// count, not a narrower one. A non-key-account machine simply has no
// telemetry row, so it falls out as never_reported — the same semantics
// never_reported already has elsewhere, just not pre-filtered away here.

export type BPAnalyticsKpis = {
  totalMachines: number;
  healthy: number;
  stale: number;
  neverReported: number;
  /** Sum of Machine.in_invoiceValue across every machine belonging to
   * this business partner (not just the current page of the Machines
   * listing). Plain integer total, currency-agnostic — formatting is the
   * frontend's job, same as every other KPI here. */
  totalRevenue: number;
};

export type BPModelBreakdownItem = {
  modelName: string | null;
  machineCount: number;
};

export type BPUsageTrendPoint = {
  date: string; // "YYYY-MM-DD"
  totalDailyOperationHrs: number;
};

export type BPActivityStatusBreakdownItem = {
  activityStatusName: string;
  count: number;
};

export type BusinessPartnerMachineAnalytics = {
  kpis: BPAnalyticsKpis;
  modelBreakdown: BPModelBreakdownItem[];
  usageTrend: BPUsageTrendPoint[];
};

export type BusinessPartnerActivityAnalytics = {
  activities: {
    resolvable: boolean;
    statusBreakdown: BPActivityStatusBreakdownItem[];
  };
};

const DEFAULT_USAGE_TREND_WINDOW_DAYS = 30; // same default as getUtilizationTrends' caller
const DEFAULT_ACTIVITY_WINDOW_DAYS = 90; // matches BPActivities' own ACTIVITY_WINDOW_DAYS default

// One page comfortably covers a single BP's activity volume in a 90-day
// window; the pagination loop below still walks every page regardless, so
// this only needs raising if that assumption stops holding — not
// load-bearing for correctness, same reasoning as consiteMachineInfo's
// PAGE_SIZE comment.
const ACTIVITIES_PAGE_SIZE = 200;

function defaultWindowStart(to: Date, windowDays: number): Date {
  const from = new Date(to);
  from.setDate(from.getDate() - windowDays);
  return from;
}

function formatDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

type BPMachineStatusRow = {
  modelName: string | null;
  syncedAt: Date | null;
  lastReportedAt: Date | null;
  // Machine.in_invoiceValue (the "IN" billing source — see
  // BusinessPartnerMachine's header comment in this file for why gr_/in_/
  // byd_ are kept as separate document sources rather than merged into one
  // "purchase value"). Aliased to camelCase here only because raw SQL
  // returns column names verbatim; the underlying column stays snake_cased.
  inInvoiceValue: number | null;
};

async function getKpisAndModelBreakdown(
  businessPartnerId: string,
  staleCutoff: Date,
): Promise<{ kpis: BPAnalyticsKpis; modelBreakdown: BPModelBreakdownItem[] }> {
  const rows = await prisma.$queryRaw<BPMachineStatusRow[]>`
    SELECT
      m."modelName",
      m."in_invoiceValue" AS "inInvoiceValue",
      latest."syncedAt",
      latest."lastReportedAt"
    ${MACHINE_WITH_LATEST_TELEMETRY_FROM}
    WHERE m."customerId" = ${businessPartnerId}
  `;

  const kpis: BPAnalyticsKpis = {
    totalMachines: rows.length,
    healthy: 0,
    stale: 0,
    neverReported: 0,
    // Sum of every one of this BP's machines' in_invoiceValue, not just
    // the current page — same "all machines for this BP" scope
    // totalMachines/modelBreakdown already use, not the paginated
    // BPMachines listing's page size.
    totalRevenue: 0,
  };
  const modelCounts = new Map<string | null, number>();

  for (const row of rows) {
    const status = resolveMachineStatus(row, staleCutoff);
    if (status === "healthy") kpis.healthy += 1;
    else if (status === "stale") kpis.stale += 1;
    else kpis.neverReported += 1;

    kpis.totalRevenue += row.inInvoiceValue ?? 0;

    modelCounts.set(row.modelName, (modelCounts.get(row.modelName) ?? 0) + 1);
  }

  const modelBreakdown = [...modelCounts.entries()]
    .map(([modelName, machineCount]) => ({ modelName, machineCount }))
    .sort((a, b) => b.machineCount - a.machineCount);

  return { kpis, modelBreakdown };
}

async function getUsageTrend(
  businessPartnerId: string,
  dateFrom: Date,
  dateTo: Date,
): Promise<BPUsageTrendPoint[]> {
  // Same lastReportedAt-falls-back-to-syncedAt date resolution as
  // getUtilizationTrends — not a new convention invented for this query.
  const rows = await prisma.machineTelemetry.findMany({
    where: {
      machine: { customerId: businessPartnerId },
      OR: [
        { lastReportedAt: { gte: dateFrom, lte: dateTo } },
        { lastReportedAt: null, syncedAt: { gte: dateFrom, lte: dateTo } },
      ],
    },
    select: { dailyOperationHrs: true, lastReportedAt: true, syncedAt: true },
  });

  const totalsByDate = new Map<string, number>();
  for (const row of rows) {
    // No reliable delta for this reading (first sync, meter reset/
    // reassignment) — excluded from the sum, not silently treated as 0.
    if (row.dailyOperationHrs === null) continue;

    const date = (row.lastReportedAt ?? row.syncedAt)
      .toISOString()
      .slice(0, 10);
    totalsByDate.set(
      date,
      (totalsByDate.get(date) ?? 0) + row.dailyOperationHrs.toNumber(),
    );
  }

  return [...totalsByDate.entries()]
    .map(([date, totalDailyOperationHrs]) => ({ date, totalDailyOperationHrs }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

async function getActivityStatusBreakdown(
  businessPartnerId: string,
  fromDate: string,
  toDate: string,
): Promise<{
  resolvable: boolean;
  statusBreakdown: BPActivityStatusBreakdownItem[];
}> {
  const countsByStatus = new Map<string, number>();
  let pageNumber = 1;
  let totalFetched = 0;

  // Walks every page in the window via the existing, already-proven
  // getActivitiesForBusinessPartner — same accumulate-until-covered loop
  // shape as fetchAllConSiteMachines/fetchAllInsiteMachines (stop on
  // totalCount reached OR a short/empty page, whichever comes first, so a
  // count/data mismatch can't spin this into an infinite loop).
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const result = await getActivitiesForBusinessPartner(businessPartnerId, {
      fromDate,
      toDate,
      pageNumber,
      pageSize: ACTIVITIES_PAGE_SIZE,
    });

    if (!result.resolvable) {
      return { resolvable: false, statusBreakdown: [] };
    }

    const { data, totalCount } = result.response;
    for (const activity of data) {
      countsByStatus.set(
        activity.activityStatusName,
        (countsByStatus.get(activity.activityStatusName) ?? 0) + 1,
      );
    }
    totalFetched += data.length;

    if (
      data.length === 0 ||
      data.length < ACTIVITIES_PAGE_SIZE ||
      totalFetched >= totalCount
    ) {
      break;
    }
    pageNumber += 1;
  }

  const statusBreakdown = [...countsByStatus.entries()].map(
    ([activityStatusName, count]) => ({ activityStatusName, count }),
  );

  return { resolvable: true, statusBreakdown };
}

// Fast, DB-only half of what used to be getBusinessPartnerAnalytics — no
// Mobility call, so this resolves quickly regardless of how long
// getBusinessPartnerActivityAnalytics (below) takes. See this section's
// header comment for why it's now its own function/endpoint.
export async function getBusinessPartnerMachineAnalytics(
  businessPartnerId: string,
  dateFrom?: Date,
  dateTo?: Date,
  now: Date = new Date(),
  staleThresholdDays: number = DEFAULT_STALE_THRESHOLD_DAYS,
): Promise<BusinessPartnerMachineAnalytics> {
  const staleCutoff = new Date(now);
  staleCutoff.setDate(staleCutoff.getDate() - staleThresholdDays);

  const usageTrendTo = dateTo ?? now;
  const usageTrendFrom =
    dateFrom ??
    defaultWindowStart(usageTrendTo, DEFAULT_USAGE_TREND_WINDOW_DAYS);

  const [{ kpis, modelBreakdown }, usageTrend] = await Promise.all([
    getKpisAndModelBreakdown(businessPartnerId, staleCutoff),
    getUsageTrend(businessPartnerId, usageTrendFrom, usageTrendTo),
  ]);

  return { kpis, modelBreakdown, usageTrend };
}

// Slow, Mobility-backed half — see this section's header comment for why
// it's now split from getBusinessPartnerMachineAnalytics above.
export async function getBusinessPartnerActivityAnalytics(
  businessPartnerId: string,
  dateFrom?: Date,
  dateTo?: Date,
  now: Date = new Date(),
): Promise<BusinessPartnerActivityAnalytics> {
  const activitiesTo = dateTo ?? now;
  const activitiesFrom =
    dateFrom ?? defaultWindowStart(activitiesTo, DEFAULT_ACTIVITY_WINDOW_DAYS);

  const activities = await getActivityStatusBreakdown(
    businessPartnerId,
    formatDateOnly(activitiesFrom),
    formatDateOnly(activitiesTo),
  );

  return { activities };
}
