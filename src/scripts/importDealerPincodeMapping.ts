// scripts/importDealerPincodeMapping.ts
//
// One-time, manually-run import of the dealer/pincode mapping workbook from
// local disk — no HTTP, no queue, no worker. The reference-data load this
// is for happens once (maybe again if Hitachi sends a corrected sheet), so
// the full controller/queue/worker stack built for an admin-triggered,
// in-app import is unnecessary ceremony for this case; this script reuses
// the same core logic (importDealerPincodeMappingFromBuffer) so there's no
// second copy of the parse/upsert rules to keep in sync.
//
// Run with:
//   npx ts-node -r tsconfig-paths/register src/scripts/importDealerPincodeMapping.ts src/scripts/data/Dealer_pincodes.xlsx 8fdd0de0-a890-4993-8ac6-569d32551699
//
// <filePath>          path to the two-sheet workbook (PIN CODES + Summary)
// <triggeredByUserId> an existing User.id — DealerPincodeMappingImportLog.
//                     triggeredById is a required FK, so this is required
//                     even for a manually-run script (keeps the same audit
//                     trail every other import leaves behind).
//
// WHY dotenv.config() first: same reasoning as worker.ts — this script
// needs DATABASE_URL (and, if an error file is produced, the AWS_* vars),
// and dotenv must load before any module that reads process.env at import
// time (@shared/config/prisma does exactly that).
import dotenv from "dotenv";
dotenv.config();

import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import { prisma } from "@shared/config/prisma";
import logger from "@shared/utils/logger";
import { buildAndUploadErrorExcel } from "@import-export/utils/errorExcelBuilder";
import { importDealerPincodeMappingFromBuffer } from "@modules/dealer-pincode-mapping/dealerPincodeMapping.service";
import {
  createPendingLog,
  markLogProcessing,
  markLogCompleted,
  markLogFailed,
} from "@modules/dealer-pincode-mapping/dealerPincodeMappingImportLog.service";

async function main(): Promise<void> {
  const [filePath, triggeredByUserId] = process.argv.slice(2);

  if (!filePath || !triggeredByUserId) {
    logger.error(
      "Usage: npx ts-node scripts/importDealerPincodeMapping.ts <filePath> <triggeredByUserId>",
    );
    process.exit(1);
  }

  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    logger.error(`File not found: ${resolvedPath}`);
    process.exit(1);
  }

  const triggeredBy = await prisma.user.findUnique({
    where: { id: triggeredByUserId },
    select: { id: true },
  });
  if (!triggeredBy) {
    logger.error(`No User found with id: ${triggeredByUserId}`);
    await prisma.$disconnect();
    process.exit(1);
  }

  // Pre-generated so the log row exists before any processing starts —
  // same reasoning as the controller/worker path (see their comments).
  // There's no real S3 key for a local run; fileS3Key stores the source
  // filename instead, purely for traceability in the log table (it isn't
  // used to fetch anything here — the schema field is just a string,
  // not an S3-checked reference).
  const logId = randomUUID();
  const fileBuffer = fs.readFileSync(resolvedPath);

  await createPendingLog({
    id: logId,
    triggeredById: triggeredBy.id,
    fileS3Key: `local:${path.basename(resolvedPath)}`,
  });

  try {
    await markLogProcessing(logId);
    logger.info(
      `[importDealerPincodeMapping] Processing ${resolvedPath} (logId=${logId})...`,
    );

    const result = await importDealerPincodeMappingFromBuffer(
      fileBuffer,
      logId,
    );

    let errorFileS3Key: string | null = null;
    if (result.failedRows > 0) {
      errorFileS3Key = await buildAndUploadErrorExcel({
        filePrefix: logId,
        logId,
        allRawRows: result.allRawRows,
        errors: result.errors,
      });
    }

    await markLogCompleted(logId, {
      totalRows: result.totalRows,
      rowsUpserted: result.rowsUpserted,
      stubsCreated: result.stubsCreated,
      failedRows: result.failedRows,
      errorFileS3Key,
    });

    logger.info(
      `[importDealerPincodeMapping] Done. ${result.rowsUpserted}/${result.totalRows} rows upserted, ` +
        `${result.stubsCreated} stub dealer(s) created, ${result.failedRows} row(s) failed.` +
        (errorFileS3Key ? ` Error file: ${errorFileS3Key}` : ""),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[importDealerPincodeMapping] Failed: ${message}`);
    await markLogFailed(logId, message);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();
