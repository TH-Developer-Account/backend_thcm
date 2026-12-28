// modules/machine-equipment/machineEquipment.types.ts
//
// Raw shape exactly as ZEQUIPMENT_ODATA_SRV's EquipmentSet('<MSN>') sends
// it, plus the normalized Machine-update shape machineEquipmentMapper.ts
// produces from it. Same split as inventory.types.ts — kept separate from
// the fetch/mapper files so the mapper can depend on this file alone.
//
// Every field SAP returns is a string in the raw OData v2 JSON payload
// (confirmed from the sample response), dates and the warranty-years
// count included — parsed only in the mapper, never trusted as typed here.

export type EquipmentRaw = {
  MSNNo: string;
  MSNDesc?: string;
  Status?: string;
  Material?: string;
  MaterialDesc?: string;
  MasterWarranty?: string;
  WarrantyStartDate?: string; // "YYYY-MM-DD"; "0000-00-00" = no date (see mapper)
  WarrantyEndDate?: string; // same sentinel as WarrantyStartDate
  WarrantyText?: string;
  ServiceDealer?: string;
  ServiceDealerDesc?: string;
  CostCenter?: string;
  CostCenterDesc?: string;
  MainWorkCenter?: string;
  ResponsiblePlant?: string;
  ResponsiblePlantDesc?: string;
  EndCustomer?: string;
  EngineSerialNo?: string;
};

// Partial Machine update, keyed by machineSerialNumber (= MSNNo). Every
// field is optional/nullable, same convention as MachineBillingUpdate —
// the writer applies whatever this run resolved, as a plain Prisma update.
export type MachineEquipmentUpdate = {
  mcDescription?: string | null;
  mcStatus?: string | null;
  material?: string | null;
  materialDesc?: string | null;
  masterWarranty?: number | null;
  warrantyStart?: Date | null;
  warrantyEnd?: Date | null;
  warrantyText?: string | null;
  serviceDealerCode?: string | null;
  serviceDealerDesc?: string | null;
  costCenter?: string | null;
  costCenterDesc?: string | null;
  mainWorkCenter?: string | null;
  plant?: string | null;
  responsiblePlantDesc?: string | null;
  endCustomer?: string | null;
  engineSerialNo?: string | null;
};
