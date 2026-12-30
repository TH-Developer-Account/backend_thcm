// machineServiceDealerAssignment.service.ts
//
// Thin DB-access layer for MachineServiceDealerAssignment -- the one row per
// machine that stores which sales/service/parts dealer is currently
// committed for it, plus the in-progress "candidate" streak used to debounce
// a newly-observed pincode before it's trusted (see schema.prisma's comment
// on the model). All decision logic (when to start/increment/promote/clear
// a candidate) lives in machineServiceDealerStability.service.ts -- this
// file only reads and writes rows.
import { prisma } from "@shared/config/prisma";
import { Prisma } from "../../prisma/generated/prisma/client";
import type { ResolvedDealerRoles } from "./dealerPincodeMapping.types";

type LatestPincodeRow = {
  machineSerialNumber: string;
  pincode: string | null;
};

/**
 * Each given machine's most recent MachineTelemetry row's pincode, keyed by
 * machineSerialNumber. Same "latest row per machine" convention as
 * machineTelemetryDashboard.service.ts's getLatestTelemetryRows (DISTINCT ON,
 * ordered by syncedAt desc then id desc to break ties deterministically).
 * A machine with no MachineTelemetry rows at all is simply absent from the
 * returned map -- never defaulted to null, so callers can tell "no reading
 * yet" apart from "latest reading had no resolved pincode".
 */
export async function getLatestPincodeBySerialNumber(
  serialNumbers: string[],
): Promise<Map<string, string | null>> {
  if (serialNumbers.length === 0) return new Map();

  const rows = await prisma.$queryRaw<LatestPincodeRow[]>`
    SELECT DISTINCT ON (mt."machineSerialNumber")
      mt."machineSerialNumber" AS "machineSerialNumber",
      mt."pincode" AS "pincode"
    FROM "MachineTelemetry" mt
    WHERE mt."machineSerialNumber" IN (${Prisma.join(serialNumbers)})
    ORDER BY mt."machineSerialNumber", mt."syncedAt" DESC, mt."id" DESC
  `;

  return new Map(rows.map((row) => [row.machineSerialNumber, row.pincode]));
}

/** Existing MachineServiceDealerAssignment rows for the given machines, keyed by machineSerialNumber. */
export async function getAssignmentsBySerialNumber(serialNumbers: string[]) {
  if (serialNumbers.length === 0) return new Map();

  const rows = await prisma.machineServiceDealerAssignment.findMany({
    where: { machineSerialNumber: { in: serialNumbers } },
  });

  return new Map(rows.map((row) => [row.machineSerialNumber, row]));
}

/**
 * First-ever assignment for a machine -- commits immediately (per the agreed
 * design: nothing to protect against yet, so no candidate streak is started).
 */
export function createCommittedAssignment(
  machineSerialNumber: string,
  pincode: string,
  resolved: ResolvedDealerRoles,
) {
  return prisma.machineServiceDealerAssignment.create({
    data: {
      machineSerialNumber,
      pincode,
      salesDealerId: resolved.salesDealerId,
      serviceDealerId: resolved.serviceDealerId,
      partsDealerId: resolved.partsDealerId,
      resolutionSource: resolved.source,
      assignedAt: new Date(),
    },
  });
}

/** Promotes a stable candidate pincode to committed, clearing the candidate streak. */
export function promoteCandidate(
  id: string,
  pincode: string,
  resolved: ResolvedDealerRoles,
) {
  return prisma.machineServiceDealerAssignment.update({
    where: { id },
    data: {
      pincode,
      salesDealerId: resolved.salesDealerId,
      serviceDealerId: resolved.serviceDealerId,
      partsDealerId: resolved.partsDealerId,
      resolutionSource: resolved.source,
      assignedAt: new Date(),
      candidatePincode: null,
      candidateFirstSeenAt: null,
      candidateConsecutiveDays: null,
    },
  });
}

/** Starts (or restarts, for a third pincode) a candidate streak at day 1. */
export function startCandidate(id: string, pincode: string) {
  return prisma.machineServiceDealerAssignment.update({
    where: { id },
    data: {
      candidatePincode: pincode,
      candidateFirstSeenAt: new Date(),
      candidateConsecutiveDays: 1,
    },
  });
}

/** Advances an already-matching candidate streak by one consecutive day. */
export function incrementCandidate(id: string, newConsecutiveDays: number) {
  return prisma.machineServiceDealerAssignment.update({
    where: { id },
    data: { candidateConsecutiveDays: newConsecutiveDays },
  });
}

/** Drops a candidate streak -- the machine's latest pincode matched the committed one again before promotion. */
export function clearCandidate(id: string) {
  return prisma.machineServiceDealerAssignment.update({
    where: { id },
    data: {
      candidatePincode: null,
      candidateFirstSeenAt: null,
      candidateConsecutiveDays: null,
    },
  });
}
