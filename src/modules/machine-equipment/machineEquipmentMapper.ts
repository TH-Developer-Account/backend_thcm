// modules/machine-equipment/machineEquipmentMapper.ts
//
// Pure function only — no I/O, no Prisma. Takes one raw Equipment record
// and returns the Machine fields it resolves to. Kept separate from
// machineEquipmentFetch.service.ts (calls SAP) and
// machineEquipmentSync.service.ts (writes the result), same split as
// inventoryMapper.ts / inventoryFetch.service.ts / inventorySync.service.ts.

import { EquipmentRaw, MachineEquipmentUpdate } from "./machineEquipment.types";

// SAP's sentinel for "no date" on this feed (confirmed from the sample
// response: WarrantyEndDate: "0000-00-00") — never parsed as a literal
// Date; treated the same as a missing value.
const SAP_NULL_DATE = "0000-00-00";

function parseSapDate(raw: string | undefined): Date | null {
  if (!raw || raw === SAP_NULL_DATE) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// MasterWarranty is sent as a numeric string (e.g. "5"). Falls back to
// null — not 0 — on anything non-numeric, same reasoning as
// inventoryMapper.ts's parseStock: a parse failure should never read as
// "confirmed zero-year warranty".
function parseWarrantyYears(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : null;
}

// SAP sends an empty string rather than omitting a field entirely for
// several of these (confirmed from the sample: Material/MaterialDesc/
// EngineSerialNo all came back as ""), which would otherwise overwrite a
// previously-known value with blank noise on every re-sync.
function emptyToNull(raw: string | undefined): string | null {
  return raw && raw.trim() !== "" ? raw : null;
}

export function mapEquipmentToMachineUpdate(
  row: EquipmentRaw,
): MachineEquipmentUpdate {
  return {
    mcDescription: emptyToNull(row.MSNDesc),
    mcStatus: emptyToNull(row.Status),
    material: emptyToNull(row.Material),
    materialDesc: emptyToNull(row.MaterialDesc),
    masterWarranty: parseWarrantyYears(row.MasterWarranty),
    warrantyStart: parseSapDate(row.WarrantyStartDate),
    warrantyEnd: parseSapDate(row.WarrantyEndDate),
    warrantyText: emptyToNull(row.WarrantyText),
    serviceDealerCode: emptyToNull(row.ServiceDealer),
    serviceDealerDesc: emptyToNull(row.ServiceDealerDesc),
    costCenter: emptyToNull(row.CostCenter),
    costCenterDesc: emptyToNull(row.CostCenterDesc),
    mainWorkCenter: emptyToNull(row.MainWorkCenter),
    plant: emptyToNull(row.ResponsiblePlant),
    responsiblePlantDesc: emptyToNull(row.ResponsiblePlantDesc),
    endCustomer: emptyToNull(row.EndCustomer),
    engineSerialNo: emptyToNull(row.EngineSerialNo),
  };
}
