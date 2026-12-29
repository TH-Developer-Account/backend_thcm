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
  ModelNoText: string; // e.g. "Excavator - TMX20"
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
// filter fields (C1GULUTW2TC5UU3ZM5CHWO5ZPKM/T1GULUTW2TC5UU3ZM5CHWO5ZPKM)
// are deliberately still excluded from $select -- they only ever confirm
// the row matched the division filter, which is already enforced
// server-side by buildByDDivisionFilter, so there's nothing left for them
// to tell the mapper.
export type ByDBillingItemRaw = {
  C1IBR_OD_ITEM_IDsSERIAL_ID: string; // machine serial number (= MSNNo elsewhere)
  CDOC_INV_DATE: string; // "/Date(<epochMillis>)/", UTC -- ByD's own "Invoice Date"
  CDOC_UUID: string; // ByD's own "Invoice No" per its API doc
  CDPY_BUYER_UUID: string; // buyer Account ID -- matches BusinessPartner.bydId
  CIP_SALES_UNIT: string; // dealer code
  TIP_SALES_UNIT: string; // dealer name
  KCITM_BA_QTY: string; // invoiced quantity
  KCITM_NET_AM_RC: string; // billing value
  RCITM_NET_AM_RC: string; // currency code for KCITM_NET_AM_RC
  CIPR_PROD_UUID: string; // Model
  TIPR_PROD_UUID: string; // Machine Description
  Cs1ANsBE68D24F9C9F553: string; // Reversal Invoice Date, "/Date(<epochMillis>)/" -- may be empty
  Cs1ANsFB5957D22991D2B: string; // Reversal Invoice ID -- may be empty
  Cs1ANs4DAB33F6FE67218: string; // Reversal MSN Number -- may be empty, may differ from C1IBR_OD_ITEM_IDsSERIAL_ID
};

// Partial Machine update, keyed by machineSerialNumber (= MSNNo). Every
// field is prefixed by its source (gr_/in_/byd_) and written only by that
// source's mapper -- there is no merging between sources, so a field
// present from GR never gets silently overwritten by ByD or vice versa.
export type MachineBillingUpdate = {
  // ── GR (ZGR_ODATA_SRV / GRItemSet) ──────────────────────────────────────
  gr_materialDocument?: string | null;
  gr_materialDocumentYear?: string | null;
  gr_materialDocumentItem?: string | null;
  gr_goodsReceiptDate?: Date | null;
  gr_msnDescription?: string | null;
  gr_productionOrderNo?: string | null;
  gr_orderDate?: Date | null;
  gr_quantity?: number | null;
  gr_uom?: string | null;
  gr_goodsReceiptValue?: number | null;
  gr_currency?: string | null;
  gr_plant?: string | null;
  gr_plantName?: string | null;

  // ── Invoice (ZINV_ODATA_SRV / InvoiceItemSet) ───────────────────────────
  in_invoiceNo?: string | null;
  in_invoiceItemNo?: string | null;
  in_invoiceDate?: Date | null;
  in_msnDescription?: string | null;
  in_invoiceQty?: number | null;
  in_uom?: string | null;
  in_plant?: string | null;
  in_invoiceValue?: number | null;
  in_invoiceCurrency?: string | null;
  in_shipTo?: string | null;
  in_billTo?: string | null;

  // ── ByD billing analytics feed ──────────────────────────────────────────
  byd_invoiceNo?: string | null;
  byd_invoiceDate?: Date | null;
  byd_invoiceValue?: number | null;
  byd_invoiceCurrency?: string | null;
  byd_invoiceQty?: number | null;
  byd_dealerCode?: string | null;
  byd_dealerName?: string | null;
  // Raw buyer Account ID -- a literal Machine column now (not just a
  // resolution carrier), and also used by the writer to resolve
  // Machine.customerId via BusinessPartner.bydId.
  byd_buyerAccountId?: string | null;
  byd_model?: string | null;
  byd_machineDescription?: string | null;
  byd_reversalInvoiceDate?: Date | null;
  byd_reversalInvoiceId?: string | null;
  byd_reversalMsnNumber?: string | null;

  // Not literal Machine columns -- resolved via the MachineModel master
  // table instead of stored as raw gr_modelNo/gr_modelNoText. Carried
  // alongside the gr_* fields purely so the writer can resolve/create the
  // matching MachineModel row and set Machine.modelId.
  modelName?: string | null;
  modelDescription?: string | null;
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
