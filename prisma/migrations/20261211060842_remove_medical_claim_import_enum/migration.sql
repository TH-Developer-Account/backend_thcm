/*
  Warnings:

  - The values [MEDICAL_CLAIM_IMPORT] on the enum `ImportExportType` will be removed. If these variants are still used in the database, this will fail.

*/
-- AlterEnum
BEGIN;
CREATE TYPE "ImportExportType_new" AS ENUM ('LEAD_IMPORT', 'LEAD_EXPORT', 'EPC_EXPORT', 'VENDOR_ONBOARDING_EXPORT', 'MEDICAL_CLAIM_EXPORT', 'MEDICAL_ENROLLMENT_IMPORT');
ALTER TABLE "ImportExportLog" ALTER COLUMN "type" TYPE "ImportExportType_new" USING ("type"::text::"ImportExportType_new");
ALTER TYPE "ImportExportType" RENAME TO "ImportExportType_old";
ALTER TYPE "ImportExportType_new" RENAME TO "ImportExportType";
DROP TYPE "public"."ImportExportType_old";
COMMIT;
