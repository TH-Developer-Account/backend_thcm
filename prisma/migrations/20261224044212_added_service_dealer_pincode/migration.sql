-- AlterTable
ALTER TABLE "BusinessPartner" ADD COLUMN     "isStub" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "DealerPincodeMapping" (
    "id" TEXT NOT NULL,
    "pincode" TEXT NOT NULL,
    "district" TEXT,
    "stateName" TEXT,
    "salesDealerId" TEXT,
    "serviceDealerId" TEXT,
    "partsDealerId" TEXT,
    "sourceRaw" JSONB,
    "lastImportLogId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DealerPincodeMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DealerPincodeMappingImportLog" (
    "id" TEXT NOT NULL,
    "triggeredById" TEXT NOT NULL,
    "fileS3Key" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "totalRows" INTEGER,
    "rowsUpserted" INTEGER,
    "stubsCreated" INTEGER,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DealerPincodeMappingImportLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DealerPincodeMapping_pincode_key" ON "DealerPincodeMapping"("pincode");

-- CreateIndex
CREATE INDEX "DealerPincodeMapping_district_idx" ON "DealerPincodeMapping"("district");

-- CreateIndex
CREATE INDEX "DealerPincodeMappingImportLog_triggeredById_idx" ON "DealerPincodeMappingImportLog"("triggeredById");

-- AddForeignKey
ALTER TABLE "DealerPincodeMapping" ADD CONSTRAINT "DealerPincodeMapping_salesDealerId_fkey" FOREIGN KEY ("salesDealerId") REFERENCES "BusinessPartner"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DealerPincodeMapping" ADD CONSTRAINT "DealerPincodeMapping_serviceDealerId_fkey" FOREIGN KEY ("serviceDealerId") REFERENCES "BusinessPartner"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DealerPincodeMapping" ADD CONSTRAINT "DealerPincodeMapping_partsDealerId_fkey" FOREIGN KEY ("partsDealerId") REFERENCES "BusinessPartner"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DealerPincodeMapping" ADD CONSTRAINT "DealerPincodeMapping_lastImportLogId_fkey" FOREIGN KEY ("lastImportLogId") REFERENCES "DealerPincodeMappingImportLog"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DealerPincodeMappingImportLog" ADD CONSTRAINT "DealerPincodeMappingImportLog_triggeredById_fkey" FOREIGN KEY ("triggeredById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
