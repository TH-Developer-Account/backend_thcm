// scripts/runInventorySyncManually.ts
//
// One-off manual run of the plant + dealer inventory sync, for checking
// it actually works against the real SAP endpoints/DB before trusting
// the 4am cron job to it. Calls the exact same runInventorySync() the
// BullMQ worker calls (modules/inventory/inventorySync.service.ts) — this
// script is just a CLI entry point around it, same role as
// scripts/classifyMachineTelematicsSource.ts / scripts/importKeyAccountMachines.ts.
//
// Run with:
//   npx ts-node -r tsconfig-paths/register src/scripts/runInventorySyncManually.ts
//
// Needs the same env vars worker.ts does (DATABASE_URL, plus the new
// SAP_TH_MM_INVENTORY_* / SAP_BYD_INVENTORY_BASE_URL vars) — dotenv.config()
// below loads them from .env the same way worker.ts does, so this works
// run directly from the project root without a separate build step.

import dotenv from "dotenv";
dotenv.config();

import { prisma } from "@shared/config/prisma";
import { runInventorySync } from "@modules/inventory/inventorySync.service";

async function main() {
  console.info("[runInventorySyncManually] Starting manual inventory sync...");

  const summary = await runInventorySync();

  console.info("[runInventorySyncManually] Summary:", summary);

  if (summary.failed > 0) {
    console.warn(
      `[runInventorySyncManually] ${summary.failed} row(s) failed to upsert:`,
      summary.failedSerialNumbers,
    );
  }

  // Spot-check: pull a few of each kind back out of the DB so you can
  // visually confirm the right columns landed on the right rows, without
  // having to open a DB client separately.
  const [samplePlantRows, sampleDealerRows, totalCount] = await Promise.all([
    prisma.inventory.findMany({
      where: { locationType: "PLANT" },
      take: 3,
      orderBy: { syncedAt: "desc" },
    }),
    prisma.inventory.findMany({
      where: { locationType: "DEALER" },
      take: 3,
      orderBy: { syncedAt: "desc" },
    }),
    prisma.inventory.count(),
  ]);

  console.info(
    `[runInventorySyncManually] Total Inventory rows in DB: ${totalCount}`,
  );
  console.info(
    "[runInventorySyncManually] Sample PLANT rows:",
    samplePlantRows,
  );
  console.info(
    "[runInventorySyncManually] Sample DEALER rows:",
    sampleDealerRows,
  );
}

main()
  .catch((error) => {
    console.error("[runInventorySyncManually] Sync failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
