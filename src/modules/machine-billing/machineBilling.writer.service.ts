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

  // Same reasoning, for resolving ByD's buyer Account ID to an existing
  // BusinessPartner via its bydId. Unlike modelIdByName this is a lookup
  // only -- there's no "create a BusinessPartner on the fly" equivalent, so
  // an unmatched account ID just leaves Machine.customerId untouched rather
  // than being treated as missing data. null is cached too, so a buyer ID
  // with no matching BusinessPartner isn't re-queried on every later row.
  const customerIdByBydBuyerId = new Map<string, string | null>();

  for (let offset = 0; offset < entries.length; offset += DB_WRITE_BATCH_SIZE) {
    const batch = entries.slice(offset, offset + DB_WRITE_BATCH_SIZE);

    await prisma.$transaction(
      async (tx) => {
        for (const [machineSerialNumber, update] of batch) {
          // modelName/modelDescription are resolved into MachineModel below,
          // not written as raw columns -- everything else (including
          // byd_buyerAccountId, which is ALSO used below to resolve
          // customerId) stays in machineFields and is written as-is.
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

          // Resolve ByD's buyer Account ID to a BusinessPartner, if one
          // exists. No match -> customerId simply isn't included in this
          // write, leaving whatever the machine already had untouched.
          // byd_buyerAccountId itself is still written to Machine as a raw
          // column (it's in machineFields, not destructured out above), so
          // an unmatched id remains visible instead of silently vanishing.
          let customerId: string | undefined;
          const buyerAccountId = update.byd_buyerAccountId;
          if (buyerAccountId) {
            let resolved = customerIdByBydBuyerId.get(buyerAccountId);
            if (resolved === undefined) {
              const businessPartner = await tx.businessPartner.findFirst({
                where: { bydId: buyerAccountId },
                select: { id: true },
              });
              resolved = businessPartner?.id ?? null;
              customerIdByBydBuyerId.set(buyerAccountId, resolved);
            }
            customerId = resolved ?? undefined;
          }

          await tx.machine.upsert({
            where: { machineSerialNumber },
            create: {
              machineSerialNumber,
              ...machineFields,
              modelName,
              modelId,
              ...(customerId ? { customerId } : {}),
            },
            update: {
              ...machineFields,
              modelName,
              modelId,
              ...(customerId ? { customerId } : {}),
            },
          });
        }
      },
      { timeout: 120_000 },
    );
  }

  return { machinesWritten: entries.length };
}
