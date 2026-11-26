-- Settlements plan 1.3 (2026-11-26): a fuel card purchase the card voided after it came off a final driver statement. The purchase keeps the statement it was
-- deducted on (that statement stays as it was frozen); the driver is paid it back once, on their next statement, and this column names the statement that paid it
-- back (set when that statement is finalized, cleared if it is voided). Nullable; no row changes.
ALTER TABLE "fuel_transactions" ADD COLUMN IF NOT EXISTS "refund_settlement_id" TEXT;
CREATE INDEX IF NOT EXISTS "fuel_transactions_refund_settlement_id_idx" ON "fuel_transactions" ("refund_settlement_id");
DO $$ BEGIN
  ALTER TABLE "fuel_transactions" ADD CONSTRAINT "fuel_transactions_refund_settlement_id_fkey" FOREIGN KEY ("refund_settlement_id") REFERENCES "settlements"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
