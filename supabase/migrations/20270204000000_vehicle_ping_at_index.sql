-- Generated from prisma/migrations/20270204000000_vehicle_ping_at_index/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- CreateIndex
CREATE INDEX IF NOT EXISTS "vehicle_pings_at_idx" ON "vehicle_pings"("at");
