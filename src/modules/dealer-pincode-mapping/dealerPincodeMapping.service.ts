// dealerPincodeMapping.service.ts
//
// Core import logic: parse the workbook, resolve each row's dealer (existing
// BusinessPartner match, or an auto-created stub), and upsert the
// DealerPincodeMapping row for that pincode.
//
// Separated from the worker/queue (orchestration + job lifecycle) and from
// the controller (HTTP) — same three-layer split as leadImport.services.ts /
// kernel/import-export, so this function is directly unit-testable without a
// running queue.
import { prisma } from "@shared/config/prisma";
import { downloadFromS3 } from "@shared/utils/aws-s3.services";
import { BusinessPartnerOfficeType } from "../../prisma/generated/prisma/client";
// Confirmed from app.ts's own import of dealerAuditRoutes: the dealer-audit
// module's alias is @dealerAudit (not @modules/dealer-audit), so this
// matches rather than guessing a relative path.
import { DEALER_BP_TYPE } from "@dealerAudit/dealerAuditCycle.service";
import { parseDealerPincodeSheet } from "./utils/parseDealerPincodeSheet";
import type {
  DealerPincodeImportResult,
  DealerPincodeSheetRow,
  RowError,
} from "./dealerPincodeMapping.types";

// ── Stub BusinessPartner creation ────────────────────────────────────────────
//
// Preloads every vendor code this import will need in ONE query, instead of
// a findFirst per row — critical because the same vendor code legitimately
// repeats across many rows (one dealer can serve many pincodes; see the
// Anantapur example from the design discussion: one dealer, 5 pincodes).
// Without this cache, re-importing the same vendor code five times would
// either hit the DB five times or — worse — create five duplicate stubs.
async function preloadBusinessPartnerIds(
  rows: DealerPincodeSheetRow[],
): Promise<Map<string, string>> {
  const vendorCodes = [
    ...new Set(
      rows
        .map((row) => row.vendorCode?.trim())
        .filter((code): code is string => !!code),
    ),
  ];
  if (vendorCodes.length === 0) return new Map();

  const existing = await prisma.businessPartner.findMany({
    where: { vendorCode: { in: vendorCodes } },
    select: { id: true, vendorCode: true },
  });

  // vendorCode isn't @unique on BusinessPartner — if more than one BP row
  // somehow shares a vendor code, the first one found wins.
  const map = new Map<string, string>();
  for (const bp of existing) {
    if (bp.vendorCode && !map.has(bp.vendorCode)) map.set(bp.vendorCode, bp.id);
  }
  return map;
}

function buildStubBpName(vendorCode: string, row: DealerPincodeSheetRow): string {
  return row.dealershipFullName || row.dealerShortName || vendorCode;
}

function buildSourceRaw(row: DealerPincodeSheetRow): Record<string, string | null> {
  return {
    vendorCode: row.vendorCode || null,
    customerCode: row.customerCode || null,
    dealershipFullName: row.dealershipFullName || null,
    dealerShortName: row.dealerShortName || null,
    region: row.region || null,
    zone: row.zone || null,
    exclusiveCompactDealer: row.exclusiveCompactDealer || null,
  };
}

// ── Row-level error / raw-row helpers (for errorExcelBuilder) ───────────────

function toRawRowForErrorExcel(
  row: DealerPincodeSheetRow,
): Record<string, string> {
  return {
    "pin code": row.pincode,
    district: row.district,
    "state name": row.stateName,
    "vendor code": row.vendorCode,
    "customer code": row.customerCode,
    "dealership full name": row.dealershipFullName,
  };
}

// ── Orchestration ────────────────────────────────────────────────────────────
//
// importDealerPincodeMappingFromBuffer is the actual parse+upsert logic,
// deliberately kept independent of where the buffer came from. This lets
// scripts/importDealerPincodeMapping.ts (reads a local file) and
// importDealerPincodeMappingFromS3 below (reads from S3, used by the
// /resolve-adjacent HTTP path, if re-added later) share one implementation
// instead of duplicating the upsert loop.

export async function importDealerPincodeMappingFromBuffer(
  fileBuffer: Buffer,
  logId: string,
): Promise<DealerPincodeImportResult> {
  const { rows, totalRows } = parseDealerPincodeSheet(fileBuffer);

  if (totalRows === 0) {
    return {
      totalRows: 0,
      rowsUpserted: 0,
      stubsCreated: 0,
      failedRows: 0,
      errors: [],
      allRawRows: [],
    };
  }

  const businessPartnerIdByVendorCode = await preloadBusinessPartnerIds(rows);

  const errors: RowError[] = [];
  let rowsUpserted = 0;
  let stubsCreated = 0;

  for (const row of rows) {
    const pincode = row.pincode.trim();
    if (!pincode) {
      errors.push({
        row: row.rowNumber,
        field: "pin code",
        message: "Pincode is required",
      });
      continue;
    }

    const vendorCode = row.vendorCode.trim();
    if (!vendorCode) {
      errors.push({
        row: row.rowNumber,
        field: "vendor code",
        message: "Vendor code is required",
      });
      continue;
    }

    let businessPartnerId = businessPartnerIdByVendorCode.get(vendorCode);
    if (!businessPartnerId) {
      const stub = await prisma.businessPartner.create({
        data: {
          vendorCode,
          bpName: buildStubBpName(vendorCode, row),
          bpShortName: row.dealerShortName || null,
          bpType: DEALER_BP_TYPE,
          officeType: BusinessPartnerOfficeType.HEAD_OFFICE,
          isStub: true,
          isActive: true,
        },
        select: { id: true },
      });
      businessPartnerId = stub.id;
      // Cache immediately so a LATER row with the same vendor code reuses
      // this stub instead of creating a duplicate.
      businessPartnerIdByVendorCode.set(vendorCode, businessPartnerId);
      stubsCreated += 1;
    }

    // Today's source sheet carries one vendor code per pincode (no
    // sales/service/parts differentiation yet — confirmed in the design
    // discussion), so all three role FKs point at the same BusinessPartner.
    // A future differentiated sheet would set only the role(s) it covers,
    // leaving the others alone on re-import.
    await prisma.dealerPincodeMapping.upsert({
      where: { pincode },
      create: {
        pincode,
        district: row.district || null,
        stateName: row.stateName || null,
        salesDealerId: businessPartnerId,
        serviceDealerId: businessPartnerId,
        partsDealerId: businessPartnerId,
        sourceRaw: buildSourceRaw(row),
        lastImportLogId: logId,
      },
      update: {
        district: row.district || null,
        stateName: row.stateName || null,
        salesDealerId: businessPartnerId,
        serviceDealerId: businessPartnerId,
        partsDealerId: businessPartnerId,
        sourceRaw: buildSourceRaw(row),
        lastImportLogId: logId,
      },
    });

    rowsUpserted += 1;
  }

  return {
    totalRows,
    rowsUpserted,
    stubsCreated,
    failedRows: errors.length,
    errors,
    allRawRows: errors.length > 0 ? rows.map(toRawRowForErrorExcel) : [],
  };
}

// Thin S3 wrapper — downloads, then delegates to the buffer function above.
// No upsert logic duplicated here.
export async function importDealerPincodeMappingFromS3(
  fileS3Key: string,
  logId: string,
): Promise<DealerPincodeImportResult> {
  const fileBuffer = await downloadFromS3(fileS3Key);
  return importDealerPincodeMappingFromBuffer(fileBuffer, logId);
}
