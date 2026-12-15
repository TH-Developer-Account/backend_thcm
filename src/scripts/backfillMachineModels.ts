/**
 * scripts/backfillMachineModels.ts
 *
 * One-off: creates a MachineModel row for every distinct Machine.modelName
 * already in the DB (from the original Excel import, or anything written
 * before the MachineModel table existed), and sets modelId on every Machine
 * that has a matching modelName but no modelId yet.
 *
 * Safe to re-run: upserts MachineModel by name, and only updates Machine
 * rows where modelId is still null -- never overwrites one already set.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register src/scripts/backfillMachineModels.ts
 */

import dotenv from "dotenv";
dotenv.config();

import { prisma } from "../shared/config/prisma";

async function main(): Promise<void> {
  const distinctModels = await prisma.machine.findMany({
    where: { modelName: { not: null } },
    select: { modelName: true },
    distinct: ["modelName"],
  });

  console.log(`Found ${distinctModels.length} distinct model name(s).`);

  let machinesUpdated = 0;

  for (const { modelName } of distinctModels) {
    if (!modelName) continue; // narrows the type -- the where clause above already excludes null

    const machineModel = await prisma.machineModel.upsert({
      where: { name: modelName },
      create: { name: modelName },
      update: {},
    });

    const { count } = await prisma.machine.updateMany({
      where: { modelName, modelId: null },
      data: { modelId: machineModel.id },
    });

    console.log(
      `  "${modelName}" -> ${machineModel.id} (${count} machine(s) updated)`,
    );
    machinesUpdated += count;
  }

  console.log(
    `Done. ${distinctModels.length} MachineModel row(s) ensured, ${machinesUpdated} Machine row(s) updated.`,
  );
}

main()
  .catch((error) => {
    console.error("MachineModel backfill failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
