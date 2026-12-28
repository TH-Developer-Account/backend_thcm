// utils/parseDealerPincodeSheet.ts
//
// Reads the dealer/pincode workbook's "PIN CODES" sheet into one row per
// pincode. Pure parsing — no DB, no S3, same boundary kernel/import-export/
// utils/fileParser.ts and modules/cpp/cpp.sheet.ts already draw in this
// codebase.
//
// WHY a dedicated parser instead of reusing kernel/import-export/utils/
// fileParser.ts's parseFile: that one always reads the FIRST sheet by
// position. This import needs to find a sheet by name pattern ("PIN
// CODES", which may not be first), which parseFile has no way to express.
//
// NOTE: an earlier version of this also looked for a second "Summary"
// sheet and joined it in by vendor code, on the assumption that the
// dealership columns (name, region, zone, ...) lived there. The actual
// workbook carries all of those columns on the PIN CODES sheet itself, so
// that join was dead weight — removed.
import * as XLSX from "xlsx";
import type {
  DealerPincodeSheetRow,
  ParsedDealerPincodeSheet,
} from "../dealerPincodeMapping.types";

const PIN_CODES_SHEET_PATTERN = /pin\s*codes?/i;

// Same normalization convention as fileParser.ts's normaliseRow: collapses
// embedded whitespace/newlines in header cells, lowercases, trims. Column
// headers are matched by normalized text so column order doesn't matter.
function normaliseHeaders(
  row: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key.trim().toLowerCase().replace(/\s+/g, " "),
      String(value ?? "").trim(),
    ]),
  );
}

function findSheet(workbook: XLSX.WorkBook, pattern: RegExp): string | null {
  return workbook.SheetNames.find((name) => pattern.test(name)) ?? null;
}

// WHY this exists: dealer-master workbooks like this one commonly merge
// cells in columns that repeat across many consecutive rows (Region, Zone,
// State Name) for readability. XLSX.utils.sheet_to_json only fills in the
// TOP-LEFT cell of a merged range — every other row in that range comes
// back blank — so without this step, any row that isn't the first in its
// merged block silently loses that column's value. Mutates the worksheet
// in place before sheet_to_json reads it; cheap, since this only touches
// the handful of merge ranges a sheet declares.
function fillMergedCells(sheet: XLSX.WorkSheet): void {
  const merges = sheet["!merges"];
  if (!merges) return;

  for (const range of merges) {
    const topLeftAddress = XLSX.utils.encode_cell(range.s);
    const topLeftCell = sheet[topLeftAddress];
    if (!topLeftCell) continue;

    for (let row = range.s.r; row <= range.e.r; row++) {
      for (let col = range.s.c; col <= range.e.c; col++) {
        const address = XLSX.utils.encode_cell({ r: row, c: col });
        if (address === topLeftAddress) continue;
        sheet[address] = { ...topLeftCell };
      }
    }
  }
}

function readSheetRows(
  workbook: XLSX.WorkBook,
  sheetName: string,
): Record<string, string>[] {
  const sheet = workbook.Sheets[sheetName];
  fillMergedCells(sheet);
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: "",
    raw: false,
  });
  return rawRows.map(normaliseHeaders);
}

function toDealerPincodeRow(
  raw: Record<string, string>,
  rowNumber: number,
): DealerPincodeSheetRow {
  return {
    rowNumber,
    stateName: raw["statename"] ?? "",
    circleName: raw["circle name"] ?? "",
    regionName: raw["region name"] ?? "",
    divisionName: raw["division name"] ?? "",
    officeName: raw["office name"] ?? "",
    pincode: raw["pin code"] ?? "",
    district: raw["district"] ?? "",
    vendorCode: raw["vendor code"] ?? "",
    customerCode: raw["customer code"] ?? "",
    dealershipFullName: raw["dealership full name"] ?? "",
    location: raw["location"] ?? "",
    dealerShortName: raw["dealer short name"] ?? "",
    region: raw["region"] ?? "",
    exclusiveCompactDealer: raw["exclusive compact dealer"] ?? "",
    zone: raw["zone"] ?? "",
  };
}

export function parseDealerPincodeSheet(
  buffer: Buffer,
): ParsedDealerPincodeSheet {
  const workbook = XLSX.read(buffer, { type: "buffer", cellDates: false });

  const pinCodesSheetName = findSheet(workbook, PIN_CODES_SHEET_PATTERN);
  if (!pinCodesSheetName) {
    throw new Error(
      'Workbook has no sheet matching "PIN CODES". Expected a sheet named like "PIN CODES".',
    );
  }

  const rawRows = readSheetRows(workbook, pinCodesSheetName);
  const rows = rawRows.map((raw, index) => toDealerPincodeRow(raw, index + 2));

  return { rows, totalRows: rows.length };
}
