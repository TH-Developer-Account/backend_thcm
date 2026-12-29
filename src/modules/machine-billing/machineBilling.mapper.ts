import {
  ByDBillingItemRaw,
  GRItemRaw,
  InvoiceItemRaw,
  MachineBillingUpdate,
} from "./machineBilling.types";

// SAP sends dates as "MM-DD-YYYY" strings on these two custom services.
export function parseSapDate(value: string): Date {
  const [month, day, year] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

const IST_OFFSET_MILLIS = (5 * 60 + 30) * 60 * 1000;

// ByD's analytics service returns dates as "/Date(<epochMillis>)/" in UTC
// and (per the API doc) cannot convert to local time server-side, so the
// +5:30 IST offset has to be applied on our side.
export function parseByDEpochDate(value: string): Date {
  const match = value.match(/\/Date\((\d+)\)\//);
  if (!match) {
    throw new Error(`Unexpected ByD date format: "${value}"`);
  }
  return new Date(Number(match[1]) + IST_OFFSET_MILLIS);
}

// Lenient variant for optional ByD date fields (the reversal fields) --
// these are frequently empty/absent rather than always-present like
// CDOC_INV_DATE, so an unparsable value means "no reversal", not an error.
function parseByDEpochDateOrNull(
  value: string | undefined | null,
): Date | null {
  if (!value) return null;
  const match = value.match(/\/Date\((\d+)\)\//);
  if (!match) return null;
  return new Date(Number(match[1]) + IST_OFFSET_MILLIS);
}

function orNull(value: string | undefined | null): string | null {
  return value ? value : null;
}

// Shared by all three reducers below -- picking "the latest row per
// machine" is the same operation for GR, ByD and Invoice, they just differ
// in which field is the machine key and which field is the date to compare.
function pickLatestPerMachine<T>(
  rows: T[],
  getMachineSerial: (row: T) => string,
  getDate: (row: T) => Date,
): Map<string, T> {
  const latestByMachine = new Map<string, T>();

  for (const row of rows) {
    const serial = getMachineSerial(row);
    const existing = latestByMachine.get(serial);
    if (!existing || getDate(row) > getDate(existing)) {
      latestByMachine.set(serial, row);
    }
  }

  return latestByMachine;
}

export function pickLatestGRItemPerMachine(
  rows: GRItemRaw[],
): Map<string, GRItemRaw> {
  return pickLatestPerMachine(
    rows,
    (row) => row.MSNNo,
    (row) => parseSapDate(row.OrderDate),
  );
}

export function pickLatestByDBillingItemPerMachine(
  rows: ByDBillingItemRaw[],
): Map<string, ByDBillingItemRaw> {
  return pickLatestPerMachine(
    rows,
    (row) => row.C1IBR_OD_ITEM_IDsSERIAL_ID,
    (row) => parseByDEpochDate(row.CDOC_INV_DATE),
  );
}

export function pickLatestInvoiceItemPerMachine(
  rows: InvoiceItemRaw[],
): Map<string, InvoiceItemRaw> {
  return pickLatestPerMachine(
    rows,
    (row) => row.MSNNo,
    (row) => parseSapDate(row.InvoiceDate),
  );
}

// GR -> gr_* fields only. ModelNo/ModelNoText are the one exception --
// they resolve to modelId/MachineModel in the writer, not a raw column.
function mapGRItemToUpdate(row: GRItemRaw): MachineBillingUpdate {
  return {
    gr_materialDocument: row.MaterialDocument,
    gr_materialDocumentYear: row.MaterialDocumentYear,
    gr_materialDocumentItem: row.MaterialDocumentItem,
    gr_goodsReceiptDate: parseSapDate(row.MaterialDocumentDate),
    gr_msnDescription: row.MSNDescription,
    gr_productionOrderNo: row.ProductionOrderNo,
    gr_orderDate: parseSapDate(row.OrderDate),
    // Quantity/GRValue arrive as decimal strings (e.g. "3843053.44") but
    // the matching Machine columns are Int -- rounding here, same
    // precision convention as the rest of this sync.
    gr_quantity: Math.round(parseFloat(row.Quantity)),
    gr_uom: row.UoM,
    gr_goodsReceiptValue: Math.round(parseFloat(row.GRValue)),
    gr_currency: row.Currency,
    gr_plant: row.Plant,
    gr_plantName: row.PlantName,
    modelName: row.ModelNo,
    modelDescription: row.ModelNoText,
  };
}

// ByD -> byd_* fields only.
function mapByDBillingItemToUpdate(
  row: ByDBillingItemRaw,
): MachineBillingUpdate {
  return {
    byd_invoiceNo: row.CDOC_UUID,
    byd_invoiceDate: parseByDEpochDate(row.CDOC_INV_DATE),
    byd_invoiceValue: Math.round(parseFloat(row.KCITM_NET_AM_RC)),
    byd_invoiceCurrency: row.RCITM_NET_AM_RC,
    byd_invoiceQty: Math.round(parseFloat(row.KCITM_BA_QTY)),
    byd_dealerCode: row.CIP_SALES_UNIT,
    byd_dealerName: row.TIP_SALES_UNIT,
    byd_buyerAccountId: row.CDPY_BUYER_UUID,
    byd_model: row.CIPR_PROD_UUID,
    byd_machineDescription: row.TIPR_PROD_UUID,
    byd_reversalInvoiceDate: parseByDEpochDateOrNull(row.Cs1ANsBE68D24F9C9F553),
    byd_reversalInvoiceId: orNull(row.Cs1ANsFB5957D22991D2B),
    byd_reversalMsnNumber: orNull(row.Cs1ANs4DAB33F6FE67218),
  };
}

// Invoice -> in_* fields only.
function mapInvoiceItemToUpdate(row: InvoiceItemRaw): MachineBillingUpdate {
  return {
    in_invoiceNo: row.InvoiceNo,
    in_invoiceItemNo: row.InvoiceItemNo,
    in_invoiceDate: parseSapDate(row.InvoiceDate),
    in_msnDescription: row.MSNDescription,
    in_invoiceQty: Math.round(parseFloat(row.Quantity)),
    in_uom: row.UoM,
    in_plant: row.Plant,
    in_invoiceValue: Math.round(parseFloat(row.BilledValue)),
    in_invoiceCurrency: row.Currency,
    in_shipTo: row.ShipTo,
    in_billTo: row.BillTo,
  };
}

// Merges the latest GR, latest ByD and latest Invoice update per machine
// into one combined Machine-update payload. No cross-source precedence --
// each source writes only its own prefixed fields, so the three spreads
// below can never collide on a key.
export function buildMachineUpdates(
  latestGRByMachine: Map<string, GRItemRaw>,
  latestByDByMachine: Map<string, ByDBillingItemRaw>,
  latestInvoiceByMachine: Map<string, InvoiceItemRaw>,
): Map<string, MachineBillingUpdate> {
  const updates = new Map<string, MachineBillingUpdate>();

  const allMachineSerials = new Set([
    ...latestGRByMachine.keys(),
    ...latestByDByMachine.keys(),
    ...latestInvoiceByMachine.keys(),
  ]);

  for (const serial of allMachineSerials) {
    const grRow = latestGRByMachine.get(serial);
    const bydRow = latestByDByMachine.get(serial);
    const invoiceRow = latestInvoiceByMachine.get(serial);

    updates.set(serial, {
      ...(grRow ? mapGRItemToUpdate(grRow) : {}),
      ...(bydRow ? mapByDBillingItemToUpdate(bydRow) : {}),
      ...(invoiceRow ? mapInvoiceItemToUpdate(invoiceRow) : {}),
    });
  }

  return updates;
}
