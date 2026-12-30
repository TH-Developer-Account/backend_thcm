-- CreateTable
CREATE TABLE "MachineServiceDealerAssignment" (
    "id" TEXT NOT NULL,
    "machineSerialNumber" TEXT NOT NULL,
    "pincode" TEXT,
    "salesDealerId" TEXT,
    "serviceDealerId" TEXT,
    "partsDealerId" TEXT,
    "resolutionSource" TEXT,
    "assignedAt" TIMESTAMP(3),
    "candidatePincode" TEXT,
    "candidateFirstSeenAt" TIMESTAMP(3),
    "candidateConsecutiveDays" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MachineServiceDealerAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MachineServiceDealerAssignment_machineSerialNumber_key" ON "MachineServiceDealerAssignment"("machineSerialNumber");

-- CreateIndex
CREATE INDEX "MachineServiceDealerAssignment_serviceDealerId_idx" ON "MachineServiceDealerAssignment"("serviceDealerId");

-- AddForeignKey
ALTER TABLE "MachineServiceDealerAssignment" ADD CONSTRAINT "MachineServiceDealerAssignment_machineSerialNumber_fkey" FOREIGN KEY ("machineSerialNumber") REFERENCES "Machine"("machineSerialNumber") ON DELETE RESTRICT ON UPDATE CASCADE;
