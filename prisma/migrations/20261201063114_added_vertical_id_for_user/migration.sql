-- AlterTable
ALTER TABLE "HandoutRequest" ADD COLUMN     "budgetMasterId" TEXT,
ADD COLUMN     "verticalId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "verticalId" TEXT;

-- CreateIndex
CREATE INDEX "HandoutRequest_verticalId_idx" ON "HandoutRequest"("verticalId");

-- CreateIndex
CREATE INDEX "HandoutRequest_budgetMasterId_idx" ON "HandoutRequest"("budgetMasterId");

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_verticalId_fkey" FOREIGN KEY ("verticalId") REFERENCES "Vertical"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HandoutRequest" ADD CONSTRAINT "HandoutRequest_verticalId_fkey" FOREIGN KEY ("verticalId") REFERENCES "Vertical"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HandoutRequest" ADD CONSTRAINT "HandoutRequest_budgetMasterId_fkey" FOREIGN KEY ("budgetMasterId") REFERENCES "BudgetMaster"("id") ON DELETE SET NULL ON UPDATE CASCADE;
