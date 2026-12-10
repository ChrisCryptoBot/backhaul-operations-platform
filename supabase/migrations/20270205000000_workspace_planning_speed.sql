-- Generated from prisma/migrations/20270205000000_workspace_planning_speed/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Radar map row 12 (Q3): the planning speed an arrival time is worked out at. Null = the built-in 50 mph.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "planning_speed_mph" INTEGER;
