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

    // bpCode/bpName mirror plant/plantName (no longer left null) so every
    // Inventory row — plant or dealer — carries its holder's code in the
    // same field. bpCode is also what ensurePlantBusinessPartnersExist
    // (inventoryBusinessPartner.service.ts) matches against BusinessPartner.s4Id.
    bpCode: row.Plant ?? null,
    bpName: row.PlantName ?? null,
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

// The dealer feed's $select has no quantity/stock field at all (confirmed:
// RPZDD11FF18CD537E67EA1149QueryResults only exposes the five site/product
// columns below) — a dealer row's mere presence in the feed is the only
// signal ByD gives us, so it's recorded as a fixed presence flag (1),
// never a real counted quantity like the plant side's Stock.
const DEALER_PRESENCE_STOCK = 1;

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
    stock: DEALER_PRESENCE_STOCK,
    model: null,
    status: null,
  };
}
