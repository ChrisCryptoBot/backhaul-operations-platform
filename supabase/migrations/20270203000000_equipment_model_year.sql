-- Generated from prisma/migrations/20270203000000_equipment_model_year/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

ALTER TABLE "trailers" ADD COLUMN "year" INTEGER;
ALTER TABLE "loads" ADD COLUMN "min_truck_year" INTEGER;
ALTER TABLE "loads" ADD COLUMN "min_trailer_year" INTEGER;
