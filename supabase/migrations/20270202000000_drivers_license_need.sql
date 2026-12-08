-- Generated from prisma/migrations/20270202000000_drivers_license_need/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Drivers review 2026-12-07, Phase 2: the one Drivers migration (plan rev 2; Chris's answers Q2 A, Q3 A, and "start on CDL"). Chris applies it on production before this deploys. No row is rewritten.
--   drivers.license_need: which papers this driver must have on file to be given a load: 'cdl' (a CDL and a medical card: 49 CFR 383.23, 391.41), 'medical' (a medical card only:
--   a CMV of 10,001 lb or more that needs no CDL, 390.5), or 'none' (no CMV). Null: the fleet's default. A date that is typed and has lapsed blocks whatever this says.
--   workspaces.default_license_need: the fleet's default, 'cdl' for every fleet (existing ones included, so a driver with no CDL or medical date is held until the dates are on file).
--   drivers.hired_on, mvr_reviewed_on, clearinghouse_queried_on: the driver qualification dates the papers list counts (391.23 hire inquiry, 391.25 annual MVR review, 382.701
--   annual Clearinghouse query). Calendar days; never a block on their own.

ALTER TABLE "drivers" ADD COLUMN "license_need" TEXT;
ALTER TABLE "drivers" ADD CONSTRAINT "drivers_license_need_check" CHECK ("license_need" IS NULL OR "license_need" IN ('cdl', 'medical', 'none'));
ALTER TABLE "drivers" ADD COLUMN "hired_on" DATE;
ALTER TABLE "drivers" ADD COLUMN "mvr_reviewed_on" DATE;
ALTER TABLE "drivers" ADD COLUMN "clearinghouse_queried_on" DATE;

ALTER TABLE "workspaces" ADD COLUMN "default_license_need" TEXT NOT NULL DEFAULT 'cdl';
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_default_license_need_check" CHECK ("default_license_need" IN ('cdl', 'medical', 'none'));
