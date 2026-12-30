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
import {
  fetchActivitiesForBPCode,
  type MobilityActivitiesResponse,
} from "@modules/mobility/mobilityActivities.service";

export type BusinessPartnerMachine = {
  machineSerialNumber: string;
  modelName: string | null;
  plant: string | null;
  siteLocation: string | null;
  mcStatus: string | null;
};

export type GetBusinessPartnerMachinesOptions = {
  pageNumber: number;
  pageSize: number;
};

export type BusinessPartnerMachinesResult = {
  rows: BusinessPartnerMachine[];
  totalCount: number;
};

export async function getMachinesForBusinessPartner(
  businessPartnerId: string,
  { pageNumber, pageSize }: GetBusinessPartnerMachinesOptions,
): Promise<BusinessPartnerMachinesResult> {
  const where = { customerId: businessPartnerId };

  // Count + page fetched together: a stable page of a potentially large
  // machine list, not "load everything and slice in the browser" like the
  // first version of this did.
  const [rows, totalCount] = await Promise.all([
    prisma.machine.findMany({
      where,
      select: {
        machineSerialNumber: true,
        modelName: true,
        plant: true,
        siteLocation: true,
        mcStatus: true,
      },
      orderBy: { machineSerialNumber: "asc" },
      skip: (pageNumber - 1) * pageSize,
      take: pageSize,
    }),
    prisma.machine.count({ where }),
  ]);

  return { rows, totalCount };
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
