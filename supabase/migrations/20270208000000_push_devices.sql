-- Generated from prisma/migrations/20270208000000_push_devices/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Alerts review row 14, Phase 7: the computers a person has asked to be told on with the desk closed. The address and the two keys are what the browser's push service gave this browser: with the
-- desk's own key they let the desk show a pop-up there and nothing else, and they are never sent back to a page.
CREATE TABLE IF NOT EXISTS "push_devices" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    -- Their member id, or demo:<key> with sign-in off (no foreign key, as in person_notify).
    "person" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    -- When a desk was last open on it: while one is, the desk itself shows what happens.
    "seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Notices up to this moment have been sent to it or decided against.
    "pushed_up_to" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Sends in a row the push service refused.
    "failures" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_devices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "push_devices_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "push_devices_endpoint_check" CHECK ("endpoint" LIKE 'https://%')
);

-- One browser is one person's: whoever turned it on last.
CREATE UNIQUE INDEX IF NOT EXISTS "push_devices_endpoint_key" ON "push_devices"("endpoint");
CREATE INDEX IF NOT EXISTS "push_devices_workspace_id_person_idx" ON "push_devices"("workspace_id", "person");
