export type GRItemRaw = {
  MaterialDocument: string;
  MaterialDocumentYear: string;
  MaterialDocumentItem: string;
  MaterialDocumentDate: string; // "MM-DD-YYYY"
  MSNNo: string;
  MSNDescription: string;
  ProductionOrderNo: string;
  OrderDate: string; // "MM-DD-YYYY"
  Quantity: string;
  UoM: string;
  GRValue: string;
  Currency: string;
  Plant: string;
  PlantName: string;
  ModelNo: string;
  ModelNoText: string; // e.g. "Excavator - TMX20" -- not currently stored, see mapGRItemToUpdate
};

export type InvoiceItemRaw = {
  InvoiceNo: string;
  InvoiceItemNo: string;
  InvoiceDate: string; // "MM-DD-YYYY"
  MSNNo: string;
  MSNDescription: string;
  Quantity: string;
  UoM: string;
  Plant: string;
  BilledValue: string;
  Currency: string;
  ShipTo: string;
  BillTo: string;
};

// From SAP ByD's analytics OData service. Division/Machines-Description
// fields are deliberately still excluded from $select -- they only ever
// confirm the row matched the division filter, which is already enforced
// server-side by buildByDDivisionFilter, so there's nothing left for them
// to tell the mapper.
export type ByDBillingItemRaw = {
  C1IBR_OD_ITEM_IDsSERIAL_ID: string; // machine serial number (= MSNNo elsewhere)
  CDOC_INV_DATE: string; // "/Date(<epochMillis>)/", UTC
  CDOC_UUID: string; // purchase order / document number
  CDPY_BUYER_UUID: string; // buyer Account ID -- matches BusinessPartner.bydId
  CIP_SALES_UNIT: string; // dealer code
  TIP_SALES_UNIT: string; // dealer name
  KCITM_BA_QTY: string; // invoiced quantity
  KCITM_NET_AM_RC: string; // billing value -- ByD's own amount, distinct from
  // Machine.invoiceValue (owned by the separate Z-service Invoice feed)
  RCITM_NET_AM_RC: string; // currency code for KCITM_NET_AM_RC
};

// Partial Machine update, keyed by machineSerialNumber (= MSNNo).
export type MachineBillingUpdate = {
  purchaseOrderNo?: string | null;
  purchaseOrderDate?: Date | null;
  // ByD-only -- all three describe the same ByD document as
  // purchaseOrderNo/purchaseOrderDate (CDOC_UUID/CDOC_INV_DATE), never set
  // by GR. Deliberately separate from invoiceValue below, which is owned
  // by the Z-service Invoice feed and describes a different document.
  purchaseOrderValue?: number | null;
  purchaseOrderCurrency?: string | null;
  purchaseOrderQty?: number | null;
  goodsReceiptDate?: Date | null;
  goodsReceiptValue?: number | null;
  plant?: string | null;
  modelName?: string | null;
  // Not a literal Machine column -- carried alongside modelName purely so
  // the writer can resolve/create the matching MachineModel row and set
  // Machine.modelId. Only ever set together with modelName.
  modelDescription?: string | null;
  // ByD-only, new. Dealer named on the ByD billing document.
  dealerCode?: string | null;
  dealerName?: string | null;
  // Not a literal Machine column -- carried alongside purchaseOrderNo purely
  // so the writer can resolve it to Machine.customerId via
  // BusinessPartner.bydId. Never written to Machine directly.
  bydBuyerAccountId?: string | null;
  invoiceNo?: string | null;
  invoiceDate?: Date | null;
  invoiceValue?: number | null;
};

export type MachineBillingSyncSummary = {
  dateFrom: string;
  dateTo: string;
  grRowsFetched: number;
  bydRowsFetched: number;
  invoiceRowsFetched: number;
  machinesUpdated: number;
  machinesCreated: number;
};
