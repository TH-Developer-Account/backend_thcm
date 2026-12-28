// modules/machine-equipment/machineEquipmentFetch.service.ts
//
// Pure fetch adapter for ZEQUIPMENT_ODATA_SRV — one GET per MSN
// (EquipmentSet('<MSN>')), not a feed pull, so no pagination here (unlike
// inventoryFetch.service.ts's fetchPlantInventory/fetchDealerInventory).
// No mapping to Machine fields and no Prisma here — see
// machineEquipmentMapper.ts / machineEquipmentSync.service.ts for those.

import { fetchOData, unwrapODataEntity } from "@shared/utils/odata";
import { EquipmentRaw } from "./machineEquipment.types";

// Same S4 host/tenant as the plant inventory feed (th-s4-prd-a1) —
// credentials are shared (SAP_TH_MM_INVENTORY_USERNAME/PASSWORD); only
// this feed's own base URL is new (SAP_TH_EQUIPMENT_BASE_URL), since it's
// a different OData service (ZEQUIPMENT_ODATA_SRV vs ZMM_INVENTORY_ODATA_SRV)
// on the same system.
const EQUIPMENT_ENV_PREFIX = "SAP_TH_MM_INVENTORY";
const EQUIPMENT_ENTITY_SET = "EquipmentSet";

function readEquipmentBaseUrl(): string {
  const baseUrl = process.env.SAP_TH_EQUIPMENT_BASE_URL;
  if (!baseUrl) {
    throw new Error("SAP_TH_EQUIPMENT_BASE_URL must be configured");
  }
  return baseUrl;
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "response" in error &&
    (error as { response?: { status?: number } }).response?.status === 404
  );
}

// Returns null when SAP has no Equipment record for this MSN (404) — a
// normal, expected outcome for callers to skip, not an error to retry.
// Any other failure (auth, network, 5xx) is rethrown as-is.
export async function fetchEquipmentByMsn(
  msn: string,
): Promise<EquipmentRaw | null> {
  const url = `${readEquipmentBaseUrl()}/${EQUIPMENT_ENTITY_SET}('${encodeURIComponent(
    msn,
  )}')?$format=json`;

  try {
    const data = await fetchOData(url, EQUIPMENT_ENV_PREFIX);
    return unwrapODataEntity<EquipmentRaw>(data);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}
