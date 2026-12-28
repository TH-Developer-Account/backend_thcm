// modules/machine-equipment/machineEquipmentSync.service.ts
//
// Resolve-one / resolve-many for Equipment OData -> Machine. Used three
// ways: the one-time backfill script (scripts/backfillMachineEquipmentDetails.ts),
// and the two telemetry syncs' "a new machine just showed up" hooks
// (machineTelemetryInsiteSync.service.ts, machineTelemetryConSiteSync.service.ts) —
// called only for serial numbers newly created this run, not every machine
// on every run, per the agreed "first time a serial number is seen" rule.

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import { fetchEquipmentByMsn } from "./machineEquipmentFetch.service";
import { mapEquipmentToMachineUpdate } from "./machineEquipmentMapper";
import { EquipmentRaw } from "./machineEquipment.types";

export type EquipmentSyncOutcome = "updated" | "not_found" | "failed";

export type EquipmentSyncBatchSummary = {
  updated: number;
  notFound: number;
  failed: number;
};

// Default concurrency for the one-time backfill, where "lots of machines"
// means a plain Promise.all over every row would open that many
// simultaneous connections to SAP at once. The telemetry hooks pass their
// own (typically much smaller) batch straight through the same bounded
// runner below rather than duplicating it.
export const DEFAULT_EQUIPMENT_SYNC_CONCURRENCY = 50;

// One machine: one fetch, one Machine update. Composes with the bounded
// batch runner below for many machines at once.
export async function syncMachineEquipmentDetails(
  machineSerialNumber: string,
): Promise<EquipmentSyncOutcome> {
  let equipment: EquipmentRaw | null;
  try {
    equipment = await fetchEquipmentByMsn(machineSerialNumber);
  } catch (error) {
    logger.error(
      `[MachineEquipmentSync] Fetch failed for ${machineSerialNumber}: ${
        error instanceof Error ? error.message : error
      }`,
    );
    return "failed";
  }

  if (!equipment) return "not_found";

  try {
    await prisma.machine.update({
      where: { machineSerialNumber },
      data: mapEquipmentToMachineUpdate(equipment),
    });
  } catch (error) {
    logger.error(
      `[MachineEquipmentSync] Write failed for ${machineSerialNumber}: ${
        error instanceof Error ? error.message : error
      }`,
    );
    return "failed";
  }

  return "updated";
}

// Bounded-concurrency worker pool (a cursor shared across `concurrency`
// workers) rather than a dependency like p-limit — the whole job here is
// "run this one async function over a list, N at a time", which doesn't
// need more machinery than a shared index.
export async function syncMachineEquipmentDetailsBatch(
  machineSerialNumbers: string[],
  concurrency: number = DEFAULT_EQUIPMENT_SYNC_CONCURRENCY,
): Promise<EquipmentSyncBatchSummary> {
  const results: EquipmentSyncOutcome[] = new Array(
    machineSerialNumbers.length,
  );
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < machineSerialNumbers.length) {
      const index = cursor++;
      results[index] = await syncMachineEquipmentDetails(
        machineSerialNumbers[index],
      );
    }
  }

  const workerCount = Math.max(
    1,
    Math.min(concurrency, machineSerialNumbers.length),
  );
  await Promise.all(Array.from({ length: workerCount }, worker));

  return {
    updated: results.filter((r) => r === "updated").length,
    notFound: results.filter((r) => r === "not_found").length,
    failed: results.filter((r) => r === "failed").length,
  };
}
