// modules/inventory/inventory.types.ts
//
// Raw shapes exactly as each SAP source sends them, plus the one
// normalized shape both mapPlantRow/mapDealerRow (inventoryMapper.ts)
// produce from them. Keeping the raw types here — rather than inline in
// inventoryFetch.service.ts — lets inventoryMapper.ts depend on this file
// alone, without pulling in axios/odata fetch plumbing.

// ── S4 ZMM_INVENTORY_ODATA_SRV (InventorySet) — plant inventory ────────────
//
// Every field SAP returns is a string in the raw OData v2 JSON payload
// (confirmed from the sample response), Stock included — parsed to a
// number only in the mapper, never trusted as numeric here.
export type PlantInventoryRaw = {
  Msn: string;
  Plant?: string;
  PlantName?: string;
  StorageLocation?: string;
  Stock?: string;
  Model?: string;
  Status?: string;
};

// ── ByD analytics query RPZDD11FF18CD537E67EA1149QueryResults — dealer ─────
// inventory. $select is pinned to exactly these five fields (see
// inventoryFetch.service.ts) — ByD's analytics entity sets return far more
// columns than this if unselected, same reasoning as the GR/Invoice/
// employee ByD queries elsewhere in this codebase.
export type DealerInventoryRaw = {
  CSERIAL_NUMBER: string;
  CSITE_ID?: string;
  TSITE_ID?: string;
  CPRODUCT_ID?: string;
  TPRODUCT_ID?: string;
};

// ── Normalized shape both mappers produce, and what inventorySync.service.ts
// upserts into the Inventory table. One object per source row — never
// merges a plant row and a dealer row for the same serial number; last
// write (by whichever sync ran second) simply overwrites the previous one,
// per the confirmed "overwrite as seen" design.
//
// locationType reuses the generated Prisma enum directly rather than a
// hand-rolled "PLANT" | "DEALER" string union, so the two can never drift
// out of sync with schema.prisma's InventoryLocationType.
export type InventoryUpsertRow = {
  serialNumber: string;
  locationType: string;

  bpCode?: string | null;
  bpName?: string | null;
  productId?: string | null;
  productDescription?: string | null;

  plant?: string | null;
  plantName?: string | null;
  storageLocation?: string | null;
  stock?: number | null;
  model?: string | null;
  status?: string | null;
};
