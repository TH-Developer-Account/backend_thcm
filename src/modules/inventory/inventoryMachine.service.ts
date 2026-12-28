// modules/inventory/inventoryMachine.service.ts
//
// Inventory's own "a new machine just showed up" hook — same pattern as
// machineTelemetryInsiteSync.service.ts's ensureMachinesExist and
// machineTelemetryConSiteSync.service.ts's ensureMachinesClassifiedAsConsite,
// but Inventory never had an equivalent until now: Inventory.serialNumber
// has no FK to Machine (Inventory is flushed and rewritten whole every
// run, so a hard FK there would make every sync's deleteMany fail), which
// is why this never needed to exist for Inventory's own sake. It exists
// now purely so a serial number seen only in Inventory (never in
// telemetry) still gets a bare Machine row and an Equipment OData lookup.

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";

// Returns the serial numbers actually created this call, so the caller
// can run the Equipment OData lookup only for machines that are
// genuinely new — not re-check every machine on every sync run.
export async function ensureMachinesExistForInventory(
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
    `[InventorySync] Created ${missing.length} new machine(s) from Inventory data: ${missing.join(", ")}`,
  );

  return missing;
}
