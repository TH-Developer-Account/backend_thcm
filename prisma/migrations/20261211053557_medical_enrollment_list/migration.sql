/*
  Warnings:

  - A unique constraint covering the columns `[workspaceId,financialYear,mobile]` on the table `MedicalInsuranceEnrollment` will be added. If there are existing duplicate values, this will fail.
  - Made the column `employeeName` on table `MedicalInsuranceEnrollment` required. This step will fail if there are existing NULL values in that column.

*/
-- AlterTable
ALTER TABLE "MedicalInsuranceEnrollment" ADD COLUMN     "createdById" TEXT,
ADD COLUMN     "email" TEXT,
ADD COLUMN     "location" TEXT,
ADD COLUMN     "mobile" TEXT,
ADD COLUMN     "spousePremiumAmount" DECIMAL(12,2),
ALTER COLUMN "employeeName" SET NOT NULL;

-- CreateIndex
CREATE INDEX "MedicalInsuranceEnrollment_workspaceId_financialYear_idx" ON "MedicalInsuranceEnrollment"("workspaceId", "financialYear");

-- CreateIndex
CREATE UNIQUE INDEX "MedicalInsuranceEnrollment_workspaceId_financialYear_mobile_key" ON "MedicalInsuranceEnrollment"("workspaceId", "financialYear", "mobile");
