// shared/utils/machineStatus.ts
//
// Single, neutral owner of the healthy/stale/never_reported machine-health
// classification. Extracted out of modules/machine-telemetry/
// machineTelemetryDashboard.service.ts (moved verbatim — no behavior
// change there) so that kernel/business-partner/
// businessPartnerDashboard.service.ts can use the same rule without
// creating a kernel -> modules dependency: machine-telemetry already
// depends on kernel/business-partner (getActivitiesForBusinessPartner),
// so kernel importing back from machine-telemetry would have inverted
// that direction. Both sides now depend downward on this file instead.
//
// ASSUMPTION — unverified: this file sits at shared/utils/machineStatus.ts,
// two levels above the repo root, matching the relative depth
// machineTelemetryDashboard.service.ts used for this same import
// (modules/machine-telemetry/ -> ../../prisma/...). Adjust the path below
// if shared/utils/ lives somewhere else.
import { Prisma } from "../../prisma/generated/prisma/client";

export const MACHINE_STATUSES = ["healthy", "stale", "never_reported"] as const;
export type MachineStatus = (typeof MACHINE_STATUSES)[number];

// Same default every caller already used (getDataHealth, getMachineDirectory,
// getMachineDetail, getBusinessPartnerAnalytics) before this file existed —
// not a new value introduced here.
export const DEFAULT_STALE_THRESHOLD_DAYS = 7;

// Single place that decides healthy vs. stale vs. never_reported. Callers
// pass whatever "latest telemetry row for this machine" shape they already
// have (a LATERAL-join row, a plain findFirst result, etc.) — this only
// ever reads the two fields it needs off it.
export function resolveMachineStatus(
  latest: { syncedAt: Date | null; lastReportedAt: Date | null },
  staleCutoff: Date,
): MachineStatus {
  if (!latest.syncedAt) return "never_reported";
  const effectiveLastReported = latest.lastReportedAt ?? latest.syncedAt;
  return effectiveLastReported < staleCutoff ? "stale" : "healthy";
}

// Shared FROM/JOIN fragment: "every Machine row, LEFT JOIN LATERAL its
// single latest MachineTelemetry row (if any)". LEFT JOIN LATERAL, not an
// inner join — a never-reported machine has zero MachineTelemetry rows and
// must still appear with status="never_reported", which an inner join
// would silently exclude.
//
// A caller SELECTs whatever Machine (m.*) and latest-telemetry (latest.*)
// columns it needs, appends its own WHERE/ORDER BY/LIMIT, and maps each row
// through resolveMachineStatus. Used by:
//   - machine-telemetry's getMachineDirectory (paginated, isKeyAccount-scoped)
//   - machine-telemetry's getKpisAndModelBreakdown (BP analytics KPIs)
//   - kernel/business-partner's getMachinesForBusinessPartner (BP machines
//     listing, customerId-scoped) — added when this file was extracted
export const MACHINE_WITH_LATEST_TELEMETRY_FROM = Prisma.sql`
  FROM "Machine" m
  LEFT JOIN LATERAL (
    SELECT mt."lastReportedAt", mt."syncedAt", mt."readingGapDays"
    FROM "MachineTelemetry" mt
    WHERE mt."machineSerialNumber" = m."machineSerialNumber"
    ORDER BY mt."syncedAt" DESC, mt."id" DESC
    LIMIT 1
  ) latest ON true
`;
