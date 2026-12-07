-- Generated from prisma/migrations/20270201000000_ifta_canada_import_zero/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- IFTA review 2026-12-07, Phase 3: the one IFTA migration (plan rev 2; Chris's answers Q1, Q2, Q5 and MINOR 2). Chris applies it on production before this deploys. No row is rewritten.
--   ifta_mileage: Canadian pieces are kept now (Q1: Canada is held, and the return names it as a blocker instead of leaving it off silently), so the jurisdiction check takes all 64 codes
--   (US states with DC, Canadian provinces and territories: lib/fuel-normalize.ts JURISDICTION_CODES). A jurisdiction-miles file can be imported (Q2, Phase 4): method "import", and an imported
--   row may carry no trip dates (a quarter total), so started_at and ended_at become nullable, for an import only, and always together.
--   ifta_returns: a quarter with no operations is still a return to file (Articles R930.100), with nothing multiplied by any rate: rate state "none", allowed only with zero miles, gallons
--   and total, and needing no provisional confirmation. The frozen-return function gets a fixed search_path (the Supabase advisor's mutable search_path warning).
--   workspaces: the IFTA license number and base jurisdiction (Q5), printed on the Return CSV when set. Optional; the base is one of the 58 IFTA members.

ALTER TABLE "ifta_mileage" DROP CONSTRAINT IF EXISTS "ifta_mileage_jurisdiction_check";
ALTER TABLE "ifta_mileage" ADD CONSTRAINT "ifta_mileage_jurisdiction_check" CHECK ("jurisdiction" IN ('AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'));

ALTER TABLE "ifta_mileage" DROP CONSTRAINT IF EXISTS "ifta_mileage_method_check";
ALTER TABLE "ifta_mileage" ADD CONSTRAINT "ifta_mileage_method_check" CHECK ("method" IN ('eld', 'routed', 'import'));

ALTER TABLE "ifta_mileage" ALTER COLUMN "started_at" DROP NOT NULL;
ALTER TABLE "ifta_mileage" ALTER COLUMN "ended_at" DROP NOT NULL;
ALTER TABLE "ifta_mileage" ADD CONSTRAINT "ifta_mileage_dates_check" CHECK ("method" = 'import' OR ("started_at" IS NOT NULL AND "ended_at" IS NOT NULL));
ALTER TABLE "ifta_mileage" ADD CONSTRAINT "ifta_mileage_dates_together_check" CHECK (("started_at" IS NULL) = ("ended_at" IS NULL));

ALTER TABLE "ifta_returns" DROP CONSTRAINT IF EXISTS "ifta_returns_rate_state_check";
ALTER TABLE "ifta_returns" ADD CONSTRAINT "ifta_returns_rate_state_check" CHECK ("rate_state" IN ('none', 'provisional', 'mixed', 'final'));
ALTER TABLE "ifta_returns" DROP CONSTRAINT IF EXISTS "ifta_returns_provisional_check";
ALTER TABLE "ifta_returns" ADD CONSTRAINT "ifta_returns_provisional_check" CHECK ("rate_state" IN ('final', 'none') OR "provisional_confirmed");
ALTER TABLE "ifta_returns" ADD CONSTRAINT "ifta_returns_zero_check" CHECK ("rate_state" <> 'none' OR ("total" = 0 AND "miles" = 0 AND "gallons" = 0));

ALTER FUNCTION ifta_returns_frozen() SET search_path = public, pg_temp;

ALTER TABLE "workspaces" ADD COLUMN "ifta_license_number" TEXT;
ALTER TABLE "workspaces" ADD COLUMN "ifta_base_jurisdiction" TEXT;
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_ifta_base_jurisdiction_check" CHECK ("ifta_base_jurisdiction" IS NULL OR "ifta_base_jurisdiction" IN ('AL', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'ON', 'PE', 'QC', 'SK'));
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_ifta_license_number_check" CHECK ("ifta_license_number" IS NULL OR char_length("ifta_license_number") BETWEEN 1 AND 40);
