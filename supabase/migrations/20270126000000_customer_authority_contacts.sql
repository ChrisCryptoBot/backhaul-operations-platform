-- Generated from prisma/migrations/20270126000000_customer_authority_contacts/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Customers review 2026-12-06, Phase 2. A customer record keeps two contacts (Chris, Q1): the rate con contact (the existing contact_* columns, filled from rate cons when
-- blank) and accounts payable (ap_*, typed only), which an invoice bills when set. It keeps the latest FMCSA authority reading for its MC with the day it was read (Q2): a
-- broker's registration lasts only as long as its bond (49 CFR 387.307(a)), so the reading is shown with its date. Nothing is filled here: readings come from the next check.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "ap_name" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "ap_email" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "ap_phone" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "authority_state" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "authority_name" TEXT;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "authority_checked_at" TIMESTAMP(3);

-- The back-solicitation caution's look-back, in months (Q5). Blank is off until an admin sets it; not a threshold (a blank threshold means its default).
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "back_solicit_months" INTEGER;
