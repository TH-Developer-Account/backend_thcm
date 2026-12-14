-- CreateTable
CREATE TABLE "Inventory" (
    "serialNumber" TEXT NOT NULL,
    "locationType" TEXT NOT NULL,
    "bpCode" TEXT,
    "bpName" TEXT,
    "productId" TEXT,
    "productDescription" TEXT,
    "plant" TEXT,
    "plantName" TEXT,
    "storageLocation" TEXT,
    "stock" INTEGER,
    "model" TEXT,
    "status" TEXT,
    "syncedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Inventory_pkey" PRIMARY KEY ("serialNumber")
);

-- CreateIndex
CREATE INDEX "Inventory_bpCode_idx" ON "Inventory"("bpCode");

-- CreateIndex
CREATE INDEX "Inventory_locationType_idx" ON "Inventory"("locationType");
