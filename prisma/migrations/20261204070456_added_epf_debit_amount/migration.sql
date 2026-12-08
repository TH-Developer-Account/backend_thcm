-- AlterTable
ALTER TABLE "EPF" ADD COLUMN     "allotedBudget" DECIMAL(12,2),
ADD COLUMN     "crfTotal" DECIMAL(12,2),
ADD COLUMN     "dealerDebitAmount" INTEGER,
ADD COLUMN     "tataHitachiPercent" INTEGER,
ADD COLUMN     "tataHitachiShare" INTEGER;
