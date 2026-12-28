// scripts/backfillMachineEquipmentDetails.ts
//
// One-time backfill: calls ZEQUIPMENT_ODATA_SRV for every existing Machine
// row and writes back whatever details it returns. Safe to re-run — each
// machine is an independent fetch+update (syncMachineEquipmentDetails), so
// an interrupted run just leaves the untouched machines for next time;
// nothing here depends on run order or a previous run's partial state.
//
// Run with: npx ts-node -r tsconfig-paths/register src/scripts/backfillMachineEquipmentDetails.ts

import { prisma } from "../shared/config/prisma";
import logger from "../shared/utils/logger";
import {
  syncMachineEquipmentDetailsBatch,
  DEFAULT_EQUIPMENT_SYNC_CONCURRENCY,
} from "../modules/machine-equipment/machineEquipmentSync.service";

async function main(): Promise<void> {
  const machines = await prisma.machine.findMany({
    where: { isKeyAccount: true },
    select: { machineSerialNumber: true },
  });
  const serialNumbers = machines.map((machine) => machine.machineSerialNumber);

  logger.info(
    `[BackfillMachineEquipment] Starting for ${serialNumbers.length} machine(s), concurrency=${DEFAULT_EQUIPMENT_SYNC_CONCURRENCY}`,
  );

  const summary = await syncMachineEquipmentDetailsBatch(
    serialNumbers,
    DEFAULT_EQUIPMENT_SYNC_CONCURRENCY,
  );

  logger.info(`[BackfillMachineEquipment] Done: ${JSON.stringify(summary)}`);
}

main()
  .catch((error) => {
    logger.error(`[BackfillMachineEquipment] Fatal: ${error}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
