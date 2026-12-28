// dealerPincodeMappingImportLog.service.ts
//
// Single point of contact for all reads/writes to DealerPincodeMappingImportLog.
// Mirrors kernel/import-export/importExportLog.services.ts's lifecycle
// convention (createPendingLog → markProcessing → markCompleted/markFailed),
// but against its own dedicated table — see the schema comment on
// DealerPincodeMappingImportLog for why this isn't just another
// ImportExportLog row.
import { prisma } from "@shared/config/prisma";

export type CreatePendingLogInput = {
  id: string; // pre-generated — see controller comment on why
  triggeredById: string;
  fileS3Key: string;
};

export type MarkCompletedInput = {
  totalRows: number;
  rowsUpserted: number;
  stubsCreated: number;
  failedRows: number;
  errorFileS3Key?: string | null;
};

export async function createPendingLog(
  input: CreatePendingLogInput,
): Promise<string> {
  const log = await prisma.dealerPincodeMappingImportLog.create({
    data: {
      id: input.id,
      triggeredById: input.triggeredById,
      fileS3Key: input.fileS3Key,
      status: "PENDING",
    },
    select: { id: true },
  });
  return log.id;
}

export async function markLogProcessing(logId: string): Promise<void> {
  await prisma.dealerPincodeMappingImportLog.update({
    where: { id: logId },
    data: { status: "PROCESSING" },
  });
}

export async function markLogCompleted(
  logId: string,
  input: MarkCompletedInput,
): Promise<void> {
  await prisma.dealerPincodeMappingImportLog.update({
    where: { id: logId },
    data: {
      status: "COMPLETED",
      totalRows: input.totalRows,
      rowsUpserted: input.rowsUpserted,
      stubsCreated: input.stubsCreated,
      failedRows: input.failedRows,
      errorFileS3Key: input.errorFileS3Key ?? null,
    },
  });
}

export async function markLogFailed(
  logId: string,
  failureReason: string,
): Promise<void> {
  await prisma.dealerPincodeMappingImportLog.update({
    where: { id: logId },
    data: { status: "FAILED", failureReason },
  });
}

export async function findLogById(logId: string) {
  return prisma.dealerPincodeMappingImportLog.findUnique({
    where: { id: logId },
  });
}
