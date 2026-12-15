import { prisma } from "../../shared/config/prisma";
import { MachineBillingUpdate } from "./machineBilling.types";

const DB_WRITE_BATCH_SIZE = 200;

// Upserts one Machine row per update -- create a bare row (just the serial
// number) for a machine the feeds mention but that doesn't exist yet, same
// pattern as importMachineMaster.ts. Chunked into separate transactions
// rather than one giant one, since a full date-range pull can touch far
// more machines than the one-time Excel import did.
export async function writeMachineBillingUpdates(
  updatesByMachine: Map<string, MachineBillingUpdate>,
): Promise<{ machinesWritten: number }> {
  const entries = [...updatesByMachine.entries()];

  // MachineModel is a lookup/master table (one row per model name, e.g.
  // "TMX20"), resolved here rather than in the pure mapper since it needs a
  // DB round-trip. Cached across this whole run -- many machines commonly
  // share one model, so this keeps it to one upsert per distinct model
  // name instead of one per machine.
  const modelIdByName = new Map<string, string>();

  for (let offset = 0; offset < entries.length; offset += DB_WRITE_BATCH_SIZE) {
    const batch = entries.slice(offset, offset + DB_WRITE_BATCH_SIZE);

    await prisma.$transaction(
      async (tx) => {
        for (const [machineSerialNumber, update] of batch) {
          const { modelName, modelDescription, ...machineFields } = update;

          let modelId: string | undefined;
          if (modelName) {
            modelId = modelIdByName.get(modelName);
            if (!modelId) {
              const machineModel = await tx.machineModel.upsert({
                where: { name: modelName },
                create: {
                  name: modelName,
                  description: modelDescription ?? null,
                },
                // Only overwrite description when this run actually supplied
                // one -- never clobber an existing description with a blank
                // from a source that doesn't carry it (e.g. a future
                // non-GR source that sets modelName but not modelDescription).
                update: modelDescription
                  ? { description: modelDescription }
                  : {},
              });
              modelId = machineModel.id;
              modelIdByName.set(modelName, modelId);
            }
          }

          await tx.machine.upsert({
            where: { machineSerialNumber },
            create: {
              machineSerialNumber,
              ...machineFields,
              modelName,
              modelId,
            },
            update: { ...machineFields, modelName, modelId },
          });
        }
      },
      { timeout: 120_000 },
    );
  }

  return { machinesWritten: entries.length };
}
