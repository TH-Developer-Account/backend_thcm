-- Renames the existing billing columns on "Machine" to their new
-- source-prefixed names (preserving data) and adds every new column the
-- gr_/in_/byd_ restructure introduces.
--
-- HOW TO APPLY THIS SAFELY (so Prisma doesn't drop + recreate columns and
-- lose your existing backfilled data):
--   1. Replace schema.prisma with the updated version.
--   2. npx prisma migrate dev --name rename_billing_fields_to_source_prefix --create-only
--      (--create-only generates the migration file WITHOUT applying it)
--   3. Open the generated migrations/<timestamp>_rename_billing_fields_to_source_prefix/migration.sql
--      and replace its contents entirely with this file's contents.
--   4. npx prisma migrate dev   (applies the migration you just edited)
--   5. npx prisma generate
--
-- IMPORTANT CAVEAT on "plant":
--   The existing "plant" column has been shared by two different syncs --
--   GR's own Plant field (this sync) AND the separate Equipment OData
--   sync's ResponsiblePlant field -- whichever ran most recently won. This
--   migration renames the column to "gr_plant" as-is, so for any machine
--   where Equipment's sync wrote the LAST value into "plant", that value
--   will carry over into gr_plant mislabeled as if it were GR's own data.
--   There is no way to tell, after the fact, which source produced each
--   row's existing value. The new "plant" column (added fresh, NULL for
--   every row) is Equipment-only from here on, and will self-correct the
--   next time the Equipment sync runs for each machine.
--
-- RECOMMENDED: after applying this migration, re-run the backfill
-- (scripts/backfillMachineBilling.ts) for the full Apr 2026 -> today range.
-- That re-populates gr_*/in_*/byd_* directly from fresh OData pulls, so
-- whatever ambiguity the rename carried over for purchaseOrderNo/
-- purchaseOrderDate (which mixed GR-origin and ByD-origin values under the
-- old "newer wins" merge) and for "plant" above gets overwritten with
-- correct, source-accurate data. Treat the renamed values as a bridge
-- until that re-run completes, not as a final source of truth.

BEGIN;

-- ── Renames (existing data preserved under the new column name) ─────────
ALTER TABLE "Machine" RENAME COLUMN "purchaseOrderNo" TO "byd_invoiceNo";
ALTER TABLE "Machine" RENAME COLUMN "purchaseOrderDate" TO "byd_invoiceDate";
ALTER TABLE "Machine" RENAME COLUMN "purchaseOrderValue" TO "byd_invoiceValue";
ALTER TABLE "Machine" RENAME COLUMN "purchaseOrderCurrency" TO "byd_invoiceCurrency";
ALTER TABLE "Machine" RENAME COLUMN "purchaseOrderQty" TO "byd_invoiceQty";
ALTER TABLE "Machine" RENAME COLUMN "dealerCode" TO "byd_dealerCode";
ALTER TABLE "Machine" RENAME COLUMN "dealerName" TO "byd_dealerName";
ALTER TABLE "Machine" RENAME COLUMN "goodsReceiptDate" TO "gr_goodsReceiptDate";
ALTER TABLE "Machine" RENAME COLUMN "goodsReceiptValue" TO "gr_goodsReceiptValue";
ALTER TABLE "Machine" RENAME COLUMN "invoiceNo" TO "in_invoiceNo";
ALTER TABLE "Machine" RENAME COLUMN "invoiceDate" TO "in_invoiceDate";
ALTER TABLE "Machine" RENAME COLUMN "invoiceValue" TO "in_invoiceValue";
ALTER TABLE "Machine" RENAME COLUMN "plant" TO "gr_plant"; -- see caveat above

-- ── New columns (no prior data -- nothing to preserve) ───────────────────
ALTER TABLE "Machine" ADD COLUMN "gr_materialDocument" TEXT;
ALTER TABLE "Machine" ADD COLUMN "gr_materialDocumentYear" TEXT;
ALTER TABLE "Machine" ADD COLUMN "gr_materialDocumentItem" TEXT;
ALTER TABLE "Machine" ADD COLUMN "gr_msnDescription" TEXT;
ALTER TABLE "Machine" ADD COLUMN "gr_productionOrderNo" TEXT;
ALTER TABLE "Machine" ADD COLUMN "gr_orderDate" TIMESTAMP(3);
ALTER TABLE "Machine" ADD COLUMN "gr_quantity" INTEGER;
ALTER TABLE "Machine" ADD COLUMN "gr_uom" TEXT;
ALTER TABLE "Machine" ADD COLUMN "gr_currency" TEXT;
ALTER TABLE "Machine" ADD COLUMN "gr_plantName" TEXT;

ALTER TABLE "Machine" ADD COLUMN "in_invoiceItemNo" TEXT;
ALTER TABLE "Machine" ADD COLUMN "in_msnDescription" TEXT;
ALTER TABLE "Machine" ADD COLUMN "in_invoiceQty" INTEGER;
ALTER TABLE "Machine" ADD COLUMN "in_uom" TEXT;
ALTER TABLE "Machine" ADD COLUMN "in_plant" TEXT;
ALTER TABLE "Machine" ADD COLUMN "in_invoiceCurrency" TEXT;
ALTER TABLE "Machine" ADD COLUMN "in_shipTo" TEXT;
ALTER TABLE "Machine" ADD COLUMN "in_billTo" TEXT;

ALTER TABLE "Machine" ADD COLUMN "byd_buyerAccountId" TEXT;
ALTER TABLE "Machine" ADD COLUMN "byd_model" TEXT;
ALTER TABLE "Machine" ADD COLUMN "byd_machineDescription" TEXT;
ALTER TABLE "Machine" ADD COLUMN "byd_reversalInvoiceDate" TIMESTAMP(3);
ALTER TABLE "Machine" ADD COLUMN "byd_reversalInvoiceId" TEXT;
ALTER TABLE "Machine" ADD COLUMN "byd_reversalMsnNumber" TEXT;

-- Equipment-only "plant" going forward -- see caveat above.
ALTER TABLE "Machine" ADD COLUMN "plant" TEXT;

COMMIT;