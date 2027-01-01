import { Prisma } from "../../prisma/generated/prisma/client";

export const MACHINE_STATUSES = ["healthy", "stale", "never_reported"] as const;
export type MachineStatus = (typeof MACHINE_STATUSES)[number];

export const DEFAULT_STALE_THRESHOLD_DAYS = 7;

export function resolveMachineStatus(
  latest: { syncedAt: Date | null; lastReportedAt: Date | null },
  staleCutoff: Date,
): MachineStatus {
  if (!latest.syncedAt) return "never_reported";
  const effectiveLastReported = latest.lastReportedAt ?? latest.syncedAt;
  return effectiveLastReported < staleCutoff ? "stale" : "healthy";
}

// `hmr` and `pincode` added to this LATERAL subquery's SELECT list so
// callers that need the latest hour-meter reading or resolved pincode
// (e.g. the BP machines listing) can read `latest."hmr"`/`latest."pincode"`
// directly — additive only: every existing caller selects specific columns
// off `latest` (never `latest.*`), so none of them break by this subquery
// now returning more columns than before.
export const MACHINE_WITH_LATEST_TELEMETRY_FROM = Prisma.sql`
  FROM "Machine" m
  LEFT JOIN LATERAL (
    SELECT mt."lastReportedAt", mt."syncedAt", mt."readingGapDays", mt."hmr", mt."pincode"
    FROM "MachineTelemetry" mt
    WHERE mt."machineSerialNumber" = m."machineSerialNumber"
    ORDER BY mt."syncedAt" DESC, mt."id" DESC
    LIMIT 1
  ) latest ON true
`;
