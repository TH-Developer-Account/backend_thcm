// modules/inventory/inventorySync.service.ts
//
// Orchestrator: fetches both inventory sources, maps each to the common
// InventoryUpsertRow shape, and upserts into Inventory. Agnostic of which
// source a row came from — adding a third inventory feed later means
// adding one more fetch+map adapter, not touching the write path here.
// Same shape as machineTelemetrySync.service.ts (fan out into
// independent per-source syncs, one combined summary).
//
// "Overwrite as seen": a serial number dropping out of one feed and
// appearing in the other simply gets upserted with the new locationType
// and columns on the next run — no stale-row cleanup needed (confirmed).

import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import {
  fetchDealerInventory,
  fetchPlantInventory,
} from "./inventoryFetch.service";
import { mapDealerRow, mapPlantRow } from "./inventoryMapper";
import { InventoryUpsertRow } from "./inventory.types";

// Chunk size for batched upserts — same value and reasoning as
// machineTelemetryConSiteSync.service.ts's DB_WRITE_BATCH_SIZE: large
// enough to cut round-trips, small enough to keep one failed chunk's
// blast radius bounded rather than losing an entire sync run to one bad
// transaction.
const DB_WRITE_BATCH_SIZE = 500;

export type InventorySyncSummary = {
  plantRowsFetched: number;
  dealerRowsFetched: number;
  rowsUpserted: number;
  failed: number;
  failedSerialNumbers: string[];
};

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function toUpsertArgs(row: InventoryUpsertRow, syncedAt: Date) {
  const data = {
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
  };

  return {
    where: { serialNumber: row.serialNumber },
    create: { serialNumber: row.serialNumber, ...data },
    update: data,
  };
}

// Upserts in bounded-size batches rather than one `$transaction` over the
// whole set — a plant+dealer run can be tens of thousands of rows, and a
// single oversized transaction risks a long-held DB lock / timeout for no
// benefit here: rows are independent, so there's nothing a cross-row
// transaction buys. Each row's own failure (e.g. a serial number with
// stray characters) is isolated rather than aborting the whole batch.
async function upsertRows(
  rows: InventoryUpsertRow[],
  syncedAt: Date,
): Promise<{ succeeded: number; failedSerialNumbers: string[] }> {
  const failedSerialNumbers: string[] = [];
  let succeeded = 0;

  for (const batch of chunk(rows, DB_WRITE_BATCH_SIZE)) {
    const results = await Promise.allSettled(
      batch.map((row) => prisma.inventory.upsert(toUpsertArgs(row, syncedAt))),
    );

    results.forEach((result, index) => {
      if (result.status === "fulfilled") {
        succeeded += 1;
      } else {
        failedSerialNumbers.push(batch[index].serialNumber);
        logger.error(
          `[InventorySync] Failed to upsert serial ${batch[index].serialNumber}: ${result.reason}`,
        );
      }
    });
  }

  return { succeeded, failedSerialNumbers };
}

export async function runInventorySync(): Promise<InventorySyncSummary> {
  const [plantRows, dealerRows] = await Promise.all([
    fetchPlantInventory(),
    fetchDealerInventory(),
  ]);

  const syncedAt = new Date();
  const upsertRowsToWrite: InventoryUpsertRow[] = [
    ...plantRows.map(mapPlantRow),
    ...dealerRows.map(mapDealerRow),
  ];

  const { succeeded, failedSerialNumbers } = await upsertRows(
    upsertRowsToWrite,
    syncedAt,
  );

  const summary: InventorySyncSummary = {
    plantRowsFetched: plantRows.length,
    dealerRowsFetched: dealerRows.length,
    rowsUpserted: succeeded,
    failed: failedSerialNumbers.length,
    failedSerialNumbers,
  };

  logger.info(`[InventorySync] ${JSON.stringify(summary)}`);

  return summary;
}
