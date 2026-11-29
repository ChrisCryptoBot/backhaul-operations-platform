-- Generated from prisma/migrations/20270123000000_settlement_scale/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Settlements plan Phase 5 (2026-11-29): the weekly loop at scale. Additive; nothing changes until the desk writes these.
--
-- 5.4 The check number or transfer reference a contractor was paid with (a payroll run keeps payroll_reference, as before).
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "paid_reference" TEXT;
DO $$ BEGIN
  ALTER TABLE "settlements" ADD CONSTRAINT "settlements_paid_reference_check" CHECK ("paid_reference" IS NULL OR char_length("paid_reference") <= 80);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 5.3 A statement the phone bridge refused, when and why, so Data health says so instead of a retry every minute. Cleared on the next upload that goes through.
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "phone_refused_at" TIMESTAMP(3);
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "phone_refused_reason" TEXT;

-- 5.3 (Q-G) A driver whose phone link ended keeps their pay statements on the phone, read-only, for 60 days: who the phone was, and when the link ended. Cleared when they link again.
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "last_phone_user_id" TEXT;
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "unlinked_at" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "drivers_workspace_id_unlinked_at_idx" ON "drivers"("workspace_id", "unlinked_at");
