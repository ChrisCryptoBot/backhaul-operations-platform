-- Generated from prisma/migrations/20270127000000_invoices_pod_sent_numbers/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Invoices review 2026-12-06, Phase 2 (Chris's settled decisions, 2026-11-26 and 2026-12-06).
-- 2.1 Proof of delivery before invoicing: an admin setting, off by default.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "pod_to_invoice" BOOLEAN NOT NULL DEFAULT false;

-- 2.2 When an invoice went to the customer, how and to whom; 2.3 how many times it was emailed from the desk (part of the email's idempotency key).
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "sent_at" TIMESTAMP(3);
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "sent_via" TEXT;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "sent_to" TEXT;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "email_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "invoices" DROP CONSTRAINT IF EXISTS "invoices_sent_via_check";
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_sent_via_check" CHECK ("sent_via" IS NULL OR "sent_via" IN ('email', 'portal', 'factor', 'mail', 'other'));

-- 2.5 Imported numbers are kept verbatim: a number is unique only among invoices that are not void, so a voided number can be issued again.
DROP INDEX IF EXISTS "invoices_workspace_id_number_key";
CREATE UNIQUE INDEX IF NOT EXISTS "invoices_workspace_number_live_key" ON "invoices" ("workspace_id", "number") WHERE "status" <> 'void';
CREATE INDEX IF NOT EXISTS "invoices_workspace_id_number_idx" ON "invoices" ("workspace_id", "number");
