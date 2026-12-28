-- AlterTable
ALTER TABLE "DealerPincodeMappingImportLog" ADD COLUMN     "errorFileS3Key" TEXT,
ADD COLUMN     "failedRows" INTEGER;
