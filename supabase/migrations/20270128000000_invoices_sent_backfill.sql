-- Generated from prisma/migrations/20270128000000_invoices_sent_backfill/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Invoices review 2026-12-06, Phase 2 follow-on (Chris, 2026-12-06: "Count them as sent").
-- Every invoice made before the desk tracked sending (20270127000000 added sent_at) went out to its customer before the desk
-- could record it, so it is stamped as sent on its invoice date, via 'other'. Without this, all of that history shows an amber
-- "Not sent" chip. Credit memos never go out on their own, and void invoices are not payable, so neither is touched.
-- Imported and seeded invoices made after this run are stamped the same way by ensureInvoiceRecords.
UPDATE "invoices" SET "sent_at" = "issued_at", "sent_via" = 'other' WHERE "kind" = 'invoice' AND "status" <> 'void' AND "sent_at" IS NULL;
