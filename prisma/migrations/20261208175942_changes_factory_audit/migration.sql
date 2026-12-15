/*
  Warnings:

  - You are about to drop the column `closedAt` on the `FactoryAuditInstance` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "FactoryAuditInstance" DROP COLUMN "closedAt",
ALTER COLUMN "scopedCheckpointIds" SET DEFAULT ARRAY[]::TEXT[];

-- DropEnum
DROP TYPE "EvaluationState";

-- DropEnum
DROP TYPE "RoundTriggerReason";

-- CreateIndex
CREATE INDEX "FactoryAuditInstance_vendorId_idx" ON "FactoryAuditInstance"("vendorId");
