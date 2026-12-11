-- Generated from prisma/migrations/20270206000000_desk_notices/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Alerts review row 14, Phase 3: personal notifications. One row per thing that happened (desk_notices, kept 30 days), what each person has read, how each person is told, and the loads
-- a person follows. A person is their member id, or "demo:<key>" with sign-in off, so it is text with no foreign key; taking a member off the desk removes theirs (server/tl/members.ts).
CREATE TABLE IF NOT EXISTS "desk_notices" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "what" TEXT NOT NULL,
    "detail" TEXT,
    "href" TEXT NOT NULL,
    "load_id" TEXT,
    "driver_id" TEXT,
    "trailer_id" TEXT,
    "signal_key" TEXT,
    "sent_by" TEXT,
    "actor_id" TEXT,
    "by_name" TEXT,
    "cleared_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "desk_notices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "desk_notices_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "desk_notices_load_id_fkey" FOREIGN KEY ("load_id") REFERENCES "loads"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "desk_notices_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "desk_notices_trailer_id_fkey" FOREIGN KEY ("trailer_id") REFERENCES "trailers"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "desk_notices_workspace_id_created_at_idx" ON "desk_notices"("workspace_id", "created_at");
CREATE INDEX IF NOT EXISTS "desk_notices_workspace_id_signal_key_idx" ON "desk_notices"("workspace_id", "signal_key");
CREATE INDEX IF NOT EXISTS "desk_notices_load_id_idx" ON "desk_notices"("load_id");
CREATE INDEX IF NOT EXISTS "desk_notices_driver_id_idx" ON "desk_notices"("driver_id");
CREATE INDEX IF NOT EXISTS "desk_notices_trailer_id_idx" ON "desk_notices"("trailer_id");

CREATE TABLE IF NOT EXISTS "notice_reads" (
    "notice_id" TEXT NOT NULL,
    "person" TEXT NOT NULL,
    "read_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notice_reads_pkey" PRIMARY KEY ("notice_id", "person"),
    CONSTRAINT "notice_reads_notice_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "desk_notices"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "person_notify" (
    "id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "person" TEXT NOT NULL,
    "levels" JSONB NOT NULL DEFAULT '{}',
    "reach" JSONB,
    "hours" JSONB,
    "only_mine" BOOLEAN NOT NULL DEFAULT false,
    "paused_until" TIMESTAMP(3),
    "read_up_to" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "person_notify_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "person_notify_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "person_notify_workspace_id_person_key" ON "person_notify"("workspace_id", "person");

CREATE TABLE IF NOT EXISTS "load_follows" (
    "load_id" TEXT NOT NULL,
    "person" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "load_follows_pkey" PRIMARY KEY ("load_id", "person"),
    CONSTRAINT "load_follows_load_id_fkey" FOREIGN KEY ("load_id") REFERENCES "loads"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
