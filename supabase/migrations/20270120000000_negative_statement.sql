-- Generated from prisma/migrations/20270120000000_negative_statement/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Settlements plan 2.2 (2026-11-29): a contractor statement that comes to less than nothing is settled at finalize and its shortfall carried forward as an advance the driver repays on later
-- statements. That advance has its own method, so the books never read it as cash going out. Widens one check; changes no row.
ALTER TABLE "driver_advances" DROP CONSTRAINT IF EXISTS "driver_advances_method_check";
ALTER TABLE "driver_advances" ADD CONSTRAINT "driver_advances_method_check" CHECK ("method" IN ('cash', 'check', 'transfer', 'fuel_card', 'other', 'negative_statement'));
