// modules/inventory/inventoryMapper.ts
//
// Pure functions only — no I/O, no Prisma. Each takes one raw SAP row
// and returns one InventoryUpsertRow. Kept separate from
// inventoryFetch.service.ts (which knows how to call SAP) and
// inventorySync.service.ts (which knows how to write the result), so a
// change to the mapping rules never touches either of those.

import {
  DealerInventoryRaw,
  InventoryUpsertRow,
  PlantInventoryRaw,
} from "./inventory.types";

// SAP sends Stock as a numeric string (e.g. "1"). Falls back to null —
// not 0 — when the value is missing or genuinely not a number, so a
// parse failure never reads as "confirmed zero stock".
function parseStock(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function mapPlantRow(row: PlantInventoryRaw): InventoryUpsertRow {
  return {
    serialNumber: row.Msn,
    locationType: "PLANT",

    bpCode: null,
    bpName: null,
    productId: null,
    productDescription: null,

    plant: row.Plant ?? null,
    plantName: row.PlantName ?? null,
    storageLocation: row.StorageLocation ?? null,
    stock: parseStock(row.Stock),
    model: row.Model ?? null,
    status: row.Status ?? null,
  };
}

export function mapDealerRow(row: DealerInventoryRaw): InventoryUpsertRow {
  return {
    serialNumber: row.CSERIAL_NUMBER,
    locationType: "DEALER",

    bpCode: row.CSITE_ID ?? null,
    bpName: row.TSITE_ID ?? null,
    productId: row.CPRODUCT_ID ?? null,
    productDescription: row.TPRODUCT_ID ?? null,

    plant: null,
    plantName: null,
    storageLocation: null,
    stock: null,
    model: null,
    status: null,
  };
}
