-- CreateEnum
CREATE TYPE "BudgetTransactionType" AS ENUM ('COMMIT', 'REPLENISH');

-- AlterTable
ALTER TABLE "BudgetMaster" ADD COLUMN     "budgetType" TEXT,
ADD COLUMN     "isActive" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "mapCommittedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0,
ADD COLUMN     "sapAllocatedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0,
ADD COLUMN     "sapAvailableAmount" DECIMAL(65,30) NOT NULL DEFAULT 0,
ADD COLUMN     "sapCommittedAmount" DECIMAL(65,30) NOT NULL DEFAULT 0,
ADD COLUMN     "sapTotalAmount" DECIMAL(65,30) NOT NULL DEFAULT 0,
ADD COLUMN     "verticalId" TEXT,
ADD COLUMN     "zoneId" TEXT;

-- CreateTable
CREATE TABLE "BudgetTransaction" (
    "id" TEXT NOT NULL,
    "budgetMasterId" TEXT NOT NULL,
    "subjectType" "WorkflowSubjectType" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "type" "BudgetTransactionType" NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "allocatedAt" TIMESTAMP(3),
    "actorId" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BudgetTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BudgetTransaction_budgetMasterId_idx" ON "BudgetTransaction"("budgetMasterId");

-- CreateIndex
CREATE INDEX "BudgetTransaction_subjectType_subjectId_idx" ON "BudgetTransaction"("subjectType", "subjectId");

-- CreateIndex
CREATE INDEX "BudgetMaster_fiscal_year_budgetType_idx" ON "BudgetMaster"("fiscal_year", "budgetType");

-- CreateIndex
CREATE INDEX "BudgetMaster_zoneId_idx" ON "BudgetMaster"("zoneId");

-- CreateIndex
CREATE INDEX "BudgetMaster_verticalId_idx" ON "BudgetMaster"("verticalId");

-- AddForeignKey
ALTER TABLE "BudgetMaster" ADD CONSTRAINT "BudgetMaster_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "Zone"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BudgetMaster" ADD CONSTRAINT "BudgetMaster_verticalId_fkey" FOREIGN KEY ("verticalId") REFERENCES "Vertical"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BudgetTransaction" ADD CONSTRAINT "BudgetTransaction_budgetMasterId_fkey" FOREIGN KEY ("budgetMasterId") REFERENCES "BudgetMaster"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BudgetTransaction" ADD CONSTRAINT "BudgetTransaction_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
