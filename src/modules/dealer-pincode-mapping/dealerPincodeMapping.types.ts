// dealerPincodeMapping.types.ts
//
// Shared types for the dealer-pincode-mapping import pipeline. Kept in one
// file (not scattered across service/worker/controller) since several
// modules in this domain need the same row/result shapes.

// ── Parsed sheet row (utils/parseDealerPincodeSheet.ts) ─────────────────────
//
// One flat row per PIN CODES sheet entry — there is no second sheet to join
// against; every column this import needs (postal hierarchy, pincode,
// vendor/customer code, dealership name, region, zone, ...) lives on the
// same row. Earlier this type was split into PinCodeSheetRow + a separately
// joined SummarySheetRow, on the assumption that the dealership columns
// lived on a "Summary" sheet keyed by vendor code — the actual workbook
// carries them all on the one sheet, so that join (and the "orphan row, no
// Summary match" failure mode it implied) never applied and has been
// removed.
export type DealerPincodeSheetRow = {
  // 1-based row number in the PIN CODES sheet (header = row 1, first data
  // row = row 2) — used to point the user back at a specific error.
  rowNumber: number;

  // Postal (India Post) hierarchy columns A–G
  stateName: string;
  circleName: string;
  regionName: string; // "Region Name" — postal region, e.g. "Bhubaneshwar Region"
  divisionName: string;
  officeName: string;
  pincode: string;
  district: string;

  // Dealer/business columns H–O
  vendorCode: string;
  customerCode: string;
  dealershipFullName: string;
  location: string;
  dealerShortName: string;
  region: string; // "Region" — business region, e.g. "East-1" (distinct from regionName above)
  exclusiveCompactDealer: string;
  zone: string;
};

export type ParsedDealerPincodeSheet = {
  rows: DealerPincodeSheetRow[];
  totalRows: number;
};

// ── Import result (dealerPincodeMapping.service.ts) ─────────────────────────

export type RowError = { row: number; field: string; message: string };

export type DealerPincodeImportResult = {
  totalRows: number;
  rowsUpserted: number;
  stubsCreated: number;
  failedRows: number;
  errors: RowError[];
  // Only populated when there are errors — raw rows for errorExcelBuilder,
  // same "allRawRows: errors.length > 0 ? rows : []" convention as
  // leadImport.services.ts's importLeadsFromS3.
  allRawRows: Record<string, string>[];
};

// ── Dealer resolution (dealerResolver.service.ts) ───────────────────────────
//
// "EXACT_PINCODE"      -- the pincode has its own DealerPincodeMapping row.
// "DISTRICT_FALLBACK"  -- no row for the pincode itself; each role id is the
//                         majority dealer for that role among the district's
//                         other mapped pincodes (per the original machine-
//                         telemetry design: unmapped pincode -> majority
//                         dealer in the same district).
// "UNRESOLVED"         -- pincode's district is unknown (no Pincode master
//                         row), or the district has no mapped pincodes at
//                         all yet. Every role id is null.
export type DealerResolutionSource =
  | "EXACT_PINCODE"
  | "DISTRICT_FALLBACK"
  | "UNRESOLVED";

export type ResolvedDealerRoles = {
  salesDealerId: string | null;
  serviceDealerId: string | null;
  partsDealerId: string | null;
  source: DealerResolutionSource;
  // The district used for the fallback lookup (null for EXACT_PINCODE and
  // for UNRESOLVED-by-unknown-district), useful for admin-screen display /
  // debugging why a particular dealer was picked.
  district: string | null;
};
