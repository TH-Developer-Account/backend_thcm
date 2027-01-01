// kernel/business-partner/businessPartnerDashboard.service.ts
//
// Powers the BP view page's "Machines" and "Activities" tabs. Kept separate
// from businessPartner.services.ts (which owns BP CRUD/contacts/addresses)
// — this file's one job is: given a BusinessPartner id, fetch the machines
// that belong to it and the Mobility activities for it.
//
// Machine -> BusinessPartner link: Machine.customerId IS the
// BusinessPartner's id directly (confirmed — not a code to resolve, no
// join table, no custCode matching needed).
//
// Mobility's BPCode is BusinessPartner.s4Id (confirmed) — NOT
// vendorCode/internalId like the existing "bpCode" display field
// elsewhere in this module uses (businessPartner.mapper.ts's
// mapBusinessPartnerView). That field is a different, UI-only concept;
// don't reuse it here.

import { prisma } from "@shared/config/prisma";
import ApiError from "@shared/utils/apiError";
// ASSUMPTION — unverified: mirrors machineTelemetryDashboard.service.ts's
// own import of this same Prisma namespace (needed for the Decimal type
// on hmr below), assuming kernel/business-partner/ sits at the same depth
// from repo root as modules/machine-telemetry/ does. Adjust the relative
// path if this doesn't resolve.
import { Prisma } from "../../prisma/generated/prisma/client";
import {
  fetchActivitiesForBPCode,
  type MobilityActivitiesResponse,
} from "@modules/mobility/mobilityActivities.service";
// Health classification (healthy/stale/never_reported) — same rule the
// machine-telemetry module's directory/detail/BP-analytics endpoints use,
// shared from here rather than duplicated or imported from machine-telemetry
// directly (that would make this kernel file depend on a feature module;
// see shared/utils/machineStatus.ts's own header comment for why it was
// extracted there instead).
import {
  DEFAULT_STALE_THRESHOLD_DAYS,
  MACHINE_WITH_LATEST_TELEMETRY_FROM,
  resolveMachineStatus,
  type MachineStatus,
} from "@shared/utils/machineStatus";

export type BusinessPartnerMachine = {
  machineSerialNumber: string;
  modelName: string | null;
  plant: string | null;
  siteLocation: string | null;
  mcStatus: string | null;
  // Derived healthy/stale/never_reported classification — distinct from
  // mcStatus above (an unrelated, free-text BP-level machine-control
  // status already on Machine). Added so the Machines listing can show
  // the same health signal the BP Analytics page's KPI tiles already
  // summarize as counts.
  status: MachineStatus;
  // Latest cumulative hour-meter reading (MachineTelemetry.hmr), from the
  // same latest-telemetry row `status` is derived from. Null only when
  // never_reported (no telemetry row for the LEFT JOIN LATERAL to find).
  hmr: number | null;
  // Machine.warrantyEnd — plain master data, independent of telemetry.
  warrantyEnd: Date | null;
  // Same lastReportedAt `status` is derived from (falling back to
  // syncedAt happens inside resolveMachineStatus, not here) — returned
  // as-is so the listing can show it without a second lookup.
  lastReportedAt: Date | null;
  // Machine.warrantyStart/warrantyText/serviceDealerDesc — plain master
  // data from the Equipment OData sync (modules/machine-equipment), same
  // independence from telemetry/status as warrantyEnd above.
  warrantyStart: Date | null;
  warrantyText: string | null;
  serviceDealerDesc: string | null;
  // Resolved from the same latest-telemetry row `hmr`/`status`/
  // `lastReportedAt` already come from (MachineTelemetry.pincode, via
  // MACHINE_WITH_LATEST_TELEMETRY_FROM) — independent of Machine's own
  // siteLocation free text. Null whenever that row's lat/long fell
  // outside every pincode boundary, or the machine has never reported.
  pincode: string | null;
};

export type GetBusinessPartnerMachinesOptions = {
  pageNumber: number;
  pageSize: number;
};

export type BusinessPartnerMachinesResult = {
  rows: BusinessPartnerMachine[];
  totalCount: number;
};

// Raw shape $queryRaw returns for this query specifically — the existing
// four Machine columns plus the LATERAL-joined latest-telemetry columns
// resolveMachineStatus needs. syncedAt is selected (even though nothing
// here displays it) for the same reason getMachineDirectory selects it:
// it's the only way to distinguish "no telemetry row at all"
// (never_reported) from "has a row but lastReportedAt is null on it".
type RawBusinessPartnerMachineRow = {
  machineSerialNumber: string;
  modelName: string | null;
  plant: string | null;
  siteLocation: string | null;
  mcStatus: string | null;
  warrantyEnd: Date | null;
  warrantyStart: Date | null;
  warrantyText: string | null;
  serviceDealerDesc: string | null;
  syncedAt: Date | null;
  lastReportedAt: Date | null;
  // Null whenever the LEFT JOIN LATERAL finds no MachineTelemetry row
  // (never_reported) — never defaulted to 0 here, same reasoning
  // dailyOperation.ts gives for never guessing a reading.
  hmr: Prisma.Decimal | null;
  pincode: string | null;
};

export async function getMachinesForBusinessPartner(
  businessPartnerId: string,
  { pageNumber, pageSize }: GetBusinessPartnerMachinesOptions,
  now: Date = new Date(),
  staleThresholdDays: number = DEFAULT_STALE_THRESHOLD_DAYS,
): Promise<BusinessPartnerMachinesResult> {
  const staleCutoff = new Date(now);
  staleCutoff.setDate(staleCutoff.getDate() - staleThresholdDays);

  // Switched from a plain prisma.machine.findMany/count pair to raw SQL
  // here: the health status needs each machine's latest MachineTelemetry
  // row, which is exactly what MACHINE_WITH_LATEST_TELEMETRY_FROM's
  // LEFT JOIN LATERAL already resolves (one row per machine, no
  // per-machine branching) — same page+count split
  // machine-telemetry's getMachineDirectory already uses, reused here
  // rather than inventing a second "join telemetry for a known list of
  // machines" shape alongside it.
  const [rows, countRows] = await Promise.all([
    prisma.$queryRaw<RawBusinessPartnerMachineRow[]>`
      SELECT
        m."machineSerialNumber",
        m."modelName",
        m."plant",
        m."siteLocation",
        m."mcStatus",
        m."warrantyEnd",
        m."warrantyStart",
        m."warrantyText",
        m."serviceDealerDesc",
        latest."syncedAt",
        latest."lastReportedAt",
        latest."hmr",
        latest."pincode"
      ${MACHINE_WITH_LATEST_TELEMETRY_FROM}
      WHERE m."customerId" = ${businessPartnerId}
      ORDER BY m."machineSerialNumber" ASC
      LIMIT ${pageSize} OFFSET ${(pageNumber - 1) * pageSize}
    `,
    prisma.$queryRaw<{ total: bigint }[]>`
      SELECT COUNT(*) AS total
      ${MACHINE_WITH_LATEST_TELEMETRY_FROM}
      WHERE m."customerId" = ${businessPartnerId}
    `,
  ]);

  return {
    rows: rows.map((row) => ({
      machineSerialNumber: row.machineSerialNumber,
      modelName: row.modelName,
      plant: row.plant,
      siteLocation: row.siteLocation,
      mcStatus: row.mcStatus,
      status: resolveMachineStatus(row, staleCutoff),
      hmr: row.hmr !== null ? row.hmr.toNumber() : null,
      warrantyEnd: row.warrantyEnd,
      lastReportedAt: row.lastReportedAt,
      warrantyStart: row.warrantyStart,
      warrantyText: row.warrantyText,
      serviceDealerDesc: row.serviceDealerDesc,
      pincode: row.pincode,
    })),
    totalCount: Number(countRows[0]?.total ?? 0),
  };
}

export type GetBusinessPartnerActivitiesOptions = {
  fromDate: string;
  toDate: string;
  pageNumber: number;
  pageSize: number;
};

// Distinct from "zero activities": returned when the BP has no s4Id on
// file, so Mobility's BPCode can't be resolved at all. The controller
// turns this into a `resolvable: false` response rather than an error,
// so the frontend can show "not resolvable" instead of a failed request.
export type BusinessPartnerActivitiesResult =
  | { resolvable: true; response: MobilityActivitiesResponse }
  | { resolvable: false };

export async function getActivitiesForBusinessPartner(
  businessPartnerId: string,
  options: GetBusinessPartnerActivitiesOptions,
): Promise<BusinessPartnerActivitiesResult> {
  const businessPartner = await prisma.businessPartner.findUnique({
    where: { id: businessPartnerId },
    select: { s4Id: true },
  });

  if (!businessPartner) {
    throw new ApiError(404, "Business partner not found");
  }

  if (!businessPartner.s4Id) {
    return { resolvable: false };
  }

  const response = await fetchActivitiesForBPCode(
    businessPartner.s4Id,
    options,
  );
  return { resolvable: true, response };
}
