-- Generated from prisma/migrations/20270207000000_notify_roles/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Alerts review row 14, Phase 4: what an admin sets for each role (a starting level, and whether a person may go below it), who said "I'm on it" on a notice, a block alert that nobody picked
-- up moving to the admins, and what a person has been emailed while away.
CREATE TABLE IF NOT EXISTS "role_notify" (
    "workspace_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "level" TEXT,
    -- Null keeps the catalogue's (Q6, Chris 2026-12-10: a lapsed card with a load, and keys or the money switch changed, start required).
    "required" BOOLEAN,
    "updated_by" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "role_notify_pkey" PRIMARY KEY ("workspace_id", "role", "kind"),
    CONSTRAINT "role_notify_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "role_notify_role_check" CHECK ("role" IN ('viewer', 'dispatcher', 'driver_manager', 'accounting', 'admin')),
    CONSTRAINT "role_notify_level_check" CHECK ("level" IS NULL OR "level" IN ('off', 'list', 'popup', 'urgent')),
    -- Required and Off together would say nothing.
    CONSTRAINT "role_notify_required_check" CHECK (NOT ("required" IS TRUE AND "level" = 'off'))
);

ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "escalate_minutes" INTEGER DEFAULT 15;
DO $$ BEGIN
  ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_escalate_minutes_check" CHECK ("escalate_minutes" IS NULL OR ("escalate_minutes" BETWEEN 1 AND 240));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE "signals" ADD COLUMN IF NOT EXISTS "escalated_at" TIMESTAMP(3);
-- Only a signal first raised after this ships may move up: every one open now is marked as already past that point.
UPDATE "signals" SET "escalated_at" = CURRENT_TIMESTAMP WHERE "status" <> 'resolved' AND "escalated_at" IS NULL;

ALTER TABLE "desk_notices" ADD COLUMN IF NOT EXISTS "taken_by" TEXT;
ALTER TABLE "desk_notices" ADD COLUMN IF NOT EXISTS "taken_at" TIMESTAMP(3);

ALTER TABLE "person_notify" ADD COLUMN IF NOT EXISTS "emailed_up_to" TIMESTAMP(3);
ALTER TABLE "person_notify" ADD COLUMN IF NOT EXISTS "emailed_at" TIMESTAMP(3);
ALTER TABLE "person_notify" ADD COLUMN IF NOT EXISTS "summary_at" INTEGER;
DO $$ BEGIN
  ALTER TABLE "person_notify" ADD CONSTRAINT "person_notify_summary_at_check" CHECK ("summary_at" IS NULL OR ("summary_at" BETWEEN 0 AND 1439));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The send-once ledger also holds a person's own emails: urgent ones waiting while they were away, and their daily summary.
ALTER TABLE "notification_log" DROP CONSTRAINT IF EXISTS "notification_log_kind_check";
ALTER TABLE "notification_log" ADD CONSTRAINT "notification_log_kind_check" CHECK ("kind" IN ('signal', 'weekly_report', 'away', 'summary'));
