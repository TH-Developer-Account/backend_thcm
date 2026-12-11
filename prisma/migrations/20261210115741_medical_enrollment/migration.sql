-- AlterEnum
ALTER TYPE "ClaimHead" ADD VALUE 'DENTAL_TREATMENT';

-- AlterEnum
ALTER TYPE "ImportExportType" ADD VALUE 'MEDICAL_ENROLLMENT_IMPORT';

-- AlterTable
ALTER TABLE "MedicalClaim" ADD COLUMN     "enrollmentId" TEXT,
ADD COLUMN     "meta" JSONB;

-- AlterTable
ALTER TABLE "MedicalClaimBill" ADD COLUMN     "meta" JSONB,
ADD COLUMN     "patient" TEXT;

-- CreateTable
CREATE TABLE "MedicalInsuranceEnrollment" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "financialYear" INTEGER NOT NULL,
    "ticketNumber" TEXT NOT NULL,
    "employeeName" TEXT,
    "grade" TEXT,
    "spouseCovered" BOOLEAN NOT NULL DEFAULT false,
    "spouseName" TEXT,
    "premiumAmount" DECIMAL(12,2),
    "importLogId" TEXT,
    "meta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MedicalInsuranceEnrollment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MedicalInsuranceEnrollment_ticketNumber_idx" ON "MedicalInsuranceEnrollment"("ticketNumber");

-- CreateIndex
CREATE UNIQUE INDEX "MedicalInsuranceEnrollment_workspaceId_financialYear_ticket_key" ON "MedicalInsuranceEnrollment"("workspaceId", "financialYear", "ticketNumber");

-- CreateIndex
CREATE INDEX "MedicalClaim_enrollmentId_idx" ON "MedicalClaim"("enrollmentId");

-- AddForeignKey
ALTER TABLE "MedicalClaim" ADD CONSTRAINT "MedicalClaim_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "MedicalInsuranceEnrollment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicalInsuranceEnrollment" ADD CONSTRAINT "MedicalInsuranceEnrollment_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
