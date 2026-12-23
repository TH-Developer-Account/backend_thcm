-- AlterTable
ALTER TABLE "Machine" ADD COLUMN     "dealerCode" TEXT,
ADD COLUMN     "dealerName" TEXT,
ADD COLUMN     "purchaseOrderCurrency" TEXT,
ADD COLUMN     "purchaseOrderQty" INTEGER,
ADD COLUMN     "purchaseOrderValue" INTEGER;
