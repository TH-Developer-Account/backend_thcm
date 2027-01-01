// modules/inventory/inventoryFetch.service.ts
//
// Pure fetch adapters — one per SAP source. Each knows only how to call
// its own OData service and return typed raw rows; no mapping to
// InventoryUpsertRow and no Prisma here (see inventoryMapper.ts /
// inventorySync.service.ts for those). Same split as
// machine-billing/machineBillingFetch.service.ts.

import {
  fetchOData,
  unwrapODataResults,
  fetchAllODataPages,
} from "@shared/utils/odata";
import { PlantInventoryRaw, DealerInventoryRaw } from "./inventory.types";

// ── Plant inventory — S4 ZMM_INVENTORY_ODATA_SRV ────────────────────────────
//
// New S4 system (th-s4-prd-a1), distinct from the GR/Invoice/Budget S4
// hosts already configured elsewhere in this codebase — own env prefix,
// not reused from theirs.
//
// Single bulk call, not paginated: the sample response shows no $skip/
// $top, and this was confirmed as a single-call feed rather than
// guessed. If SAP ever starts paging this entity set, switch this to
// fetchAllODataPages the same way fetchDealerInventory does below —
// the entity set and $format stay the same, only the call shape changes.
const PLANT_INVENTORY_ENV_PREFIX = "SAP_TH_MM_INVENTORY";
const PLANT_INVENTORY_ENTITY_SET = "InventorySet";

function readPlantInventoryBaseUrl(): string {
  const baseUrl = process.env.SAP_TH_MM_INVENTORY_BASE_URL;
  if (!baseUrl) {
    throw new Error("SAP_TH_MM_INVENTORY_BASE_URL must be configured");
  }
  return baseUrl;
}

export async function fetchPlantInventory(): Promise<PlantInventoryRaw[]> {
  const url = `${readPlantInventoryBaseUrl()}/${PLANT_INVENTORY_ENTITY_SET}?$format=json`;
  const data = await fetchOData(url, PLANT_INVENTORY_ENV_PREFIX);
  return (unwrapODataResults(data) as PlantInventoryRaw[] | undefined) ?? [];
}

// ── Dealer inventory — ByD analytics query ──────────────────────────────────
//
// Same ByD tenant as the existing employee/billing feeds, so credentials
// reuse the shared "SAP_BYD" prefix (SAP_BYD_USERNAME/PASSWORD) — only the
// base URL is feed-specific, same convention as SAP_BYD_BILLING_BASE_URL
// in machineBillingFetch.service.ts.
const DEALER_INVENTORY_ENV_PREFIX = "SAP_BYD";
const DEALER_INVENTORY_ENTITY_SET = "RPZDD11FF18CD537E67EA1149QueryResults";
const DEALER_INVENTORY_SELECT_FIELDS = [
  "TSITE_ID",
  "CSITE_ID",
  "CSERIAL_NUMBER",
  "CPRODUCT_ID",
  "TPRODUCT_ID",
];
const PAGE_SIZE = 50; // matches the confirmed-working sample's $top=50

function buildDealerInventoryPageUrl(
  baseUrl: string,
  skip: number,
  top: number,
): string {
  return (
    `${baseUrl}/${DEALER_INVENTORY_ENTITY_SET}` +
    `?$inlinecount=allpages&$select=${DEALER_INVENTORY_SELECT_FIELDS.join(",")}` +
    `&$filter=(C1M0N5KGLDVSJGC1DDMMLU8HIXP ge '11' and C1M0N5KGLDVSJGC1DDMMLU8HIXP le '13')` +
    `&$top=${top}&$skip=${skip}&$format=json`
  );
}

export function fetchDealerInventory(): Promise<DealerInventoryRaw[]> {
  const baseUrl = process.env.SAP_BYD_INVENTORY_BASE_URL;
  if (!baseUrl) {
    throw new Error("SAP_BYD_INVENTORY_BASE_URL must be configured");
  }

  return fetchAllODataPages<DealerInventoryRaw>(
    (skip, top) => buildDealerInventoryPageUrl(baseUrl, skip, top),
    DEALER_INVENTORY_ENV_PREFIX,
    PAGE_SIZE,
  );
}
