-- Generated from prisma/migrations/20270129000000_invoices_customer_money/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Invoices review 2026-12-06, Phase 3: customer money (Chris's answers Q-3A and Q-3B, 2026-12-06).
-- 3.1 The customer record an invoice bills. Filled for history by scripts/link-invoices-to-customers.ts (run by hand, dry run first); new invoices set it at issue.
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "customer_id" TEXT;
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS "invoices_workspace_id_customer_id_status_idx" ON "invoices" ("workspace_id", "customer_id", "status");

-- 3.3 Credit limit (a caution someone who bills can pass, with a reason) and credit hold (only an admin books past it).
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_limit" DECIMAL(12,2);
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_hold" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "credit_hold_reason" TEXT;
ALTER TABLE "customers" DROP CONSTRAINT IF EXISTS "customers_credit_limit_check";
ALTER TABLE "customers" ADD CONSTRAINT "customers_credit_limit_check" CHECK ("credit_limit" IS NULL OR "credit_limit" >= 0);

-- 3.2 Customer credit: money a customer paid that no invoice owes, and each use of it (applied to an invoice, or marked refunded).
CREATE TABLE IF NOT EXISTS "customer_credits" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "customer_id" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "source" TEXT NOT NULL,
  "received_at" TIMESTAMP(3) NOT NULL,
  "method" TEXT,
  "reference" TEXT,
  "payer" TEXT,
  "invoice_id" TEXT,
  "payment_id" TEXT,
  "status" TEXT NOT NULL DEFAULT 'open',
  "voided_at" TIMESTAMP(3),
  "void_reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "customer_credits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "customer_credits_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "customer_credits_source_check" CHECK ("source" IN ('overpayment', 'remittance')),
  CONSTRAINT "customer_credits_status_check" CHECK ("status" IN ('open', 'applied', 'refunded', 'void'))
);
CREATE INDEX IF NOT EXISTS "customer_credits_workspace_id_customer_id_status_idx" ON "customer_credits" ("workspace_id", "customer_id", "status");
CREATE INDEX IF NOT EXISTS "customer_credits_workspace_id_payment_id_idx" ON "customer_credits" ("workspace_id", "payment_id");
DO $$ BEGIN
  ALTER TABLE "customer_credits" ADD CONSTRAINT "customer_credits_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "customer_credits" ADD CONSTRAINT "customer_credits_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "customer_credit_uses" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "credit_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "invoice_id" TEXT,
  "payment_ref" TEXT,
  "reason" TEXT,
  "used_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "customer_credit_uses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "customer_credit_uses_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "customer_credit_uses_kind_check" CHECK ("kind" IN ('applied', 'refunded'))
);
CREATE INDEX IF NOT EXISTS "customer_credit_uses_credit_id_idx" ON "customer_credit_uses" ("credit_id");
CREATE INDEX IF NOT EXISTS "customer_credit_uses_workspace_id_payment_ref_idx" ON "customer_credit_uses" ("workspace_id", "payment_ref");
DO $$ BEGIN
  ALTER TABLE "customer_credit_uses" ADD CONSTRAINT "customer_credit_uses_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "customer_credit_uses" ADD CONSTRAINT "customer_credit_uses_credit_id_fkey" FOREIGN KEY ("credit_id") REFERENCES "customer_credits"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- invoice_payments.source gains credit_balance (a payment made from a customer credit). The column has no check constraint; the schema comment names the values.
