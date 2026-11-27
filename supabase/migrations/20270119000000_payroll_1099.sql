-- Generated from prisma/migrations/20270119000000_payroll_1099/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Payroll plan Phase 3 (2026-11-26): the 1099 tells the truth.
--
-- 1. The W-9's federal tax classification on a driver's tax profile. A corporation (C or S, or an LLC taxed as one) is generally exempt from a 1099-NEC
--    (26 CFR 1.6041-3(p)); its totals are still shown. NULL = not collected yet.
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "tax_classification" TEXT;
DO $$ BEGIN
  ALTER TABLE "drivers" ADD CONSTRAINT "drivers_tax_classification_check" CHECK ("tax_classification" IS NULL OR "tax_classification" IN ('individual_sole_prop', 'llc_single', 'llc_partnership', 'llc_c_corp', 'llc_s_corp', 'c_corp', 's_corp'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 2. Who files the 1099 for contractor pay that went through a payroll company: NULL follows the connection (a connected payroll company files), true = the
--    payroll company files, false = the carrier files everything itself.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "payroll_files_1099" BOOLEAN;

-- 3. Paying a contractor with no TIN on file once they reach the 1099 threshold is refused (backup withholding, IRC 3406) unless an admin allows that one
--    statement, with a reason. Who, when and why are kept on the statement (and in the audit log).
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "tin_override_reason" TEXT;
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "tin_override_by" TEXT;
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "tin_override_at" TIMESTAMP(3);
