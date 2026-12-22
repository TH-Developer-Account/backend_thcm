/*
  Warnings:

  - You are about to drop the column `isFactoryVendor` on the `BusinessPartner` table. All the data in the column will be lost.
  - You are about to drop the column `maxEvidence` on the `FactoryAuditCheckpoint` table. All the data in the column will be lost.
  - You are about to drop the column `minEvidence` on the `FactoryAuditCheckpoint` table. All the data in the column will be lost.
  - You are about to drop the column `businessPartnerId` on the `Supplier` table. All the data in the column will be lost.

*/
-- DropForeignKey
ALTER TABLE "Supplier" DROP CONSTRAINT "Supplier_businessPartnerId_fkey";

-- DropIndex
DROP INDEX "Supplier_businessPartnerId_key";

-- AlterTable
ALTER TABLE "BusinessPartner" DROP COLUMN "isFactoryVendor";

-- AlterTable
ALTER TABLE "FactoryAuditCheckpoint" DROP COLUMN "maxEvidence",
DROP COLUMN "minEvidence";

-- AlterTable
ALTER TABLE "MachineTelemetry" ADD COLUMN     "lastReportedAt" TIMESTAMP(3),
ADD COLUMN     "readingGapDays" INTEGER;

-- AlterTable
ALTER TABLE "Supplier" DROP COLUMN "businessPartnerId";
