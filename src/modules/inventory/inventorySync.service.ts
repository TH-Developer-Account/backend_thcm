// modules/inventory/inventorySync.service.ts
//
// Orchestrator: fetches both inventory sources, maps each to the common
// InventoryUpsertRow shape, and replaces the entire Inventory table with
// that result. Agnostic of which source a row came from — adding a third
// inventory feed later means adding one more fetch+map adapter, not
// touching the write path here.
//
// "Flush and replace" (confirmed): each run is a full snapshot from both
// feeds, not an incremental upsert. The table is cleared and rewritten
// from scratch every run, inside one transaction, so:
//   - a serial number that silently drops out of both feeds no longer
//     lingers forever with a stale syncedAt — it's simply gone next run.
//   - a serial number moving between locationType (dealer -> plant or
//     back) can never hit a stale-row primary-key conflict, since nothing
//     from the previous run survives the delete.
//   - a bad row anywhere in the batch rolls back the delete too (same
//     transaction), so a failed run leaves yesterday's data in place
//     rather than a half-written table. This is an explicit trade-off
//     against per-row resilience: there is no partial success:
//     either the whole snapshot lands, or none of it does.

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import {
  fetchDealerInventory,
  fetchPlantInventory,
} from "./inventoryFetch.service";
import { mapDealerRow, mapPlantRow } from "./inventoryMapper";
import { InventoryUpsertRow } from "./inventory.types";
import {
  ensurePlantBusinessPartnersExist,
  PlantIdentity,
} from "./inventoryBusinessPartner.service";
import { ensureMachinesExistForInventory } from "./inventoryMachine.service";
import { syncMachineEquipmentDetailsBatch } from "../machine-equipment/machineEquipmentSync.service";

export type InventorySyncSummary = {
  plantRowsFetched: number;
  dealerRowsFetched: number;
  rowsWritten: number;
  duplicatesDropped: number;
};

// Inventory.serialNumber is one global primary key — a given serial number
// can only ever be a single row (PLANT or DEALER, never both). If the same
// serial number legitimately appears in both feeds within one run, a later
// entry overwrites an earlier one here (dealer rows are appended after
// plant rows below, so dealer wins on a same-run collision) — this keeps
// the write a plain createMany with no risk of a duplicate-key failure.
function dedupeBySerialNumber(rows: InventoryUpsertRow[]): {
  rows: InventoryUpsertRow[];
  duplicatesDropped: number;
} {
  const bySerialNumber = new Map<string, InventoryUpsertRow>();
  for (const row of rows) {
    bySerialNumber.set(row.serialNumber, row);
  }

  return {
    rows: Array.from(bySerialNumber.values()),
    duplicatesDropped: rows.length - bySerialNumber.size,
  };
}

// Single transaction: if createMany throws (one malformed row is enough),
// the deleteMany rolls back with it — the table never ends up emptied by
// a run that didn't fully succeed.
async function replaceAllRows(
  rows: InventoryUpsertRow[],
  syncedAt: Date,
): Promise<number> {
  const data = rows.map((row) => ({
    serialNumber: row.serialNumber,
    locationType: row.locationType,
    bpCode: row.bpCode ?? null,
    bpName: row.bpName ?? null,
    productId: row.productId ?? null,
    productDescription: row.productDescription ?? null,
    plant: row.plant ?? null,
    plantName: row.plantName ?? null,
    storageLocation: row.storageLocation ?? null,
    stock: row.stock ?? null,
    model: row.model ?? null,
    status: row.status ?? null,
    syncedAt,
  }));

  await prisma.$transaction([
    prisma.inventory.deleteMany({}),
    prisma.inventory.createMany({ data }),
  ]);

  return data.length;
}

export async function runInventorySync(): Promise<InventorySyncSummary> {
  const [plantRows, dealerRows] = await Promise.all([
    fetchPlantInventory(),
    fetchDealerInventory(),
  ]);

  const syncedAt = new Date();
  const mappedPlantRows = plantRows.map(mapPlantRow);
  const mappedDealerRows = dealerRows.map(mapDealerRow);

  // Best-effort, separate from the Inventory write below: Inventory.bpCode
  // is a plain string with no FK to BusinessPartner, so a BusinessPartner-
  // side failure (bad plant name, etc.) must never block the Inventory
  // sync itself — ensurePlantBusinessPartnersExist logs and skips the
  // offending plant rather than throwing.
  await ensurePlantBusinessPartnersExist(
    mappedPlantRows.reduce<PlantIdentity[]>((identities, row) => {
      if (row.bpCode) {
        identities.push({
          plantCode: row.bpCode,
          plantName: row.bpName ?? null,
        });
      }
      return identities;
    }, []),
  );

  const mappedRows: InventoryUpsertRow[] = [
    ...mappedPlantRows,
    ...mappedDealerRows,
  ];

  const { rows: rowsToWrite, duplicatesDropped } =
    dedupeBySerialNumber(mappedRows);

  // Best-effort, same reasoning as ensurePlantBusinessPartnersExist above:
  // Machine is a different table with no FK from Inventory, so a problem
  // here must never block the Inventory write below. Only for serial
  // numbers genuinely new to Machine — not every row on every run — per
  // the agreed "first time a serial number is seen" rule.
  const newlyCreatedSerialNumbers = await ensureMachinesExistForInventory(
    rowsToWrite.map((row) => row.serialNumber),
  );
  if (newlyCreatedSerialNumbers.length > 0) {
    const equipmentSummary = await syncMachineEquipmentDetailsBatch(
      newlyCreatedSerialNumbers,
    );
    logger.info(
      `[InventorySync] Equipment details for ${newlyCreatedSerialNumbers.length} new machine(s): ${JSON.stringify(equipmentSummary)}`,
    );
  }

  const rowsWritten = await replaceAllRows(rowsToWrite, syncedAt);

  const summary: InventorySyncSummary = {
    plantRowsFetched: plantRows.length,
    dealerRowsFetched: dealerRows.length,
    rowsWritten,
    duplicatesDropped,
  };

  logger.info(`[InventorySync] ${JSON.stringify(summary)}`);

  return summary;
}
