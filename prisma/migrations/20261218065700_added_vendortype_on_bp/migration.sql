/*
  Warnings:

  - A unique constraint covering the columns `[businessPartnerId]` on the table `Supplier` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "BusinessPartner" ADD COLUMN     "isFactoryVendor" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Supplier" ADD COLUMN     "businessPartnerId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Supplier_businessPartnerId_key" ON "Supplier"("businessPartnerId");

-- AddForeignKey
ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_businessPartnerId_fkey" FOREIGN KEY ("businessPartnerId") REFERENCES "BusinessPartner"("id") ON DELETE SET NULL ON UPDATE CASCADE;
