-- Generated from prisma/migrations/20270118000000_payroll_classification/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Payroll plan Phase 2 (2026-11-26): one classification per driver, frozen on each statement, and one payroll id per worker.
--
-- 1. A driver's pay arrangement (company | contractor) is now the only classification. A driver whose pay arrangement was blank but whose payroll worker type was
--    set takes it as their pay arrangement (employee -> company, contractor -> contractor), so nobody silently falls back to the workspace default. The
--    payroll_worker_type column is no longer written or read for drivers; it is kept so the audit history still reads.
UPDATE "drivers"
   SET "pay_arrangement" = CASE "payroll_worker_type" WHEN 'employee' THEN 'company' ELSE 'contractor' END
 WHERE "pay_arrangement" IS NULL AND "payroll_worker_type" IN ('employee', 'contractor');

-- 2. Each statement keeps the worker type it was paid as (employee | contractor) and the payroll id it was sent under. Written at finalize (and the id again when
--    it is sent); the 1099, the journal, QuickBooks and payroll read these, so reclassifying a driver later never rewrites what was already paid.
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "worker_type" TEXT;
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "payroll_employee_id" TEXT;
DO $$ BEGIN
  ALTER TABLE "settlements" ADD CONSTRAINT "settlements_worker_type_check" CHECK ("worker_type" IS NULL OR "worker_type" IN ('employee', 'contractor'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

--    Backfill for statements already finalized (or voided): what the money readers used until now (the driver's payroll worker type) when it was set, so no 1099
--    total, journal entry or QuickBooks bill changes; otherwise the driver's resolved arrangement (explicit, then a claimed live phone link as an owner-operator,
--    then the workspace default).
UPDATE "settlements" s
   SET "worker_type" = COALESCE(
         CASE WHEN d."payroll_worker_type" IN ('employee', 'contractor') THEN d."payroll_worker_type" END,
         CASE d."pay_arrangement" WHEN 'contractor' THEN 'contractor' WHEN 'company' THEN 'employee' END,
         (SELECT CASE WHEN i."driver_role" = 'owner_op_leased' THEN 'contractor' END
            FROM "driver_link_invites" i
           WHERE i."workspace_id" = s."workspace_id" AND i."driver_id" = d."id" AND i."claimed_at" IS NOT NULL AND i."revoked_at" IS NULL
           ORDER BY i."claimed_at" DESC
           LIMIT 1),
         CASE w."default_pay_arrangement" WHEN 'contractor' THEN 'contractor' ELSE 'employee' END
       ),
       "payroll_employee_id" = COALESCE(s."payroll_employee_id", d."payroll_employee_id")
  FROM "drivers" d, "workspaces" w
 WHERE d."id" = s."driver_id" AND w."id" = s."workspace_id" AND s."status" IN ('final', 'void') AND s."worker_type" IS NULL;

CREATE INDEX IF NOT EXISTS "settlements_workspace_id_worker_type_idx" ON "settlements" ("workspace_id", "worker_type");

-- 3. One payroll id per worker in a workspace: two drivers under one id would have both statements paid to one person. This fails (on purpose) if duplicates
--    already exist; find them first with:
--      SELECT workspace_id, payroll_employee_id, count(*) FROM drivers WHERE payroll_employee_id IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS "drivers_workspace_payroll_employee_id_key" ON "drivers" ("workspace_id", "payroll_employee_id") WHERE "payroll_employee_id" IS NOT NULL;
