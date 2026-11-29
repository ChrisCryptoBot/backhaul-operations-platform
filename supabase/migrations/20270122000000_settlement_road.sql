-- Generated from prisma/migrations/20270122000000_settlement_road/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Settlements plan Phase 4 (2026-11-29): what goes wrong on the road. Additive; every setting starts as the desk works today.
--
-- 4.1 What a typed adjustment is for. NULL = typed before there were types.
ALTER TABLE "settlement_lines" ADD COLUMN IF NOT EXISTS "adjustment_type" TEXT;
DO $$ BEGIN
  ALTER TABLE "settlement_lines" ADD CONSTRAINT "settlement_lines_adjustment_type_check" CHECK ("adjustment_type" IS NULL OR ("kind" = 'adjustment' AND "adjustment_type" IN ('bonus', 'detention', 'layover', 'extra_stop', 'tarp', 'breakdown', 'tonu', 'chargeback', 'correction', 'wage_correction', 'post_tax_deduction', 'other')));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 4.2 "No driver pay owed" on a TONU, a run cancelled after the driver took it, or a leg nobody can price: one per driver and load, with who and why. One made before the load was cancelled again
-- no longer counts.
CREATE TABLE IF NOT EXISTS "driver_pay_decisions" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "driver_id" TEXT NOT NULL,
  "load_id" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "decided_by" TEXT,
  "decided_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "driver_pay_decisions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "driver_pay_decisions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "driver_pay_decisions_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "driver_pay_decisions_load_id_fkey" FOREIGN KEY ("load_id") REFERENCES "loads"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "driver_pay_decisions_driver_id_load_id_key" ON "driver_pay_decisions"("driver_id", "load_id");
CREATE INDEX IF NOT EXISTS "driver_pay_decisions_workspace_id_idx" ON "driver_pay_decisions"("workspace_id");

-- 4.6 Hold a contractor's pay for a load delivered with no proof of delivery until one is in (off), and the loads someone let through, with who and why.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "pod_hold" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS "pod_overrides" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "load_id" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "allowed_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pod_overrides_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pod_overrides_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "pod_overrides_load_id_fkey" FOREIGN KEY ("load_id") REFERENCES "loads"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "pod_overrides_load_id_key" ON "pod_overrides"("load_id");
CREATE INDEX IF NOT EXISTS "pod_overrides_workspace_id_idx" ON "pod_overrides"("workspace_id");
-- When the 15 days of 49 CFR 376.12(f) began for a contractor's statement: frozen at finalize. NULL counts from finalize, as before.
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "pay_clock_from" TIMESTAMP(3);

-- 4.7 What the fleet pays its drivers for extras: detention an hour (after some minutes), layover a day, an extra stop, a tarp. No row is the default.
CREATE TABLE IF NOT EXISTS "pay_item_rates" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "item" TEXT NOT NULL,
  "amount" DECIMAL(10,2) NOT NULL,
  "after_minutes" INTEGER,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pay_item_rates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pay_item_rates_item_check" CHECK ("item" IN ('detention', 'layover', 'extra_stop', 'tarp')),
  CONSTRAINT "pay_item_rates_amount_check" CHECK ("amount" >= 0 AND "amount" <= 10000),
  CONSTRAINT "pay_item_rates_after_check" CHECK ("after_minutes" IS NULL OR ("after_minutes" >= 0 AND "after_minutes" <= 1440)),
  CONSTRAINT "pay_item_rates_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "pay_item_rates_workspace_id_item_key" ON "pay_item_rates"("workspace_id", "item");

-- 4.7, Q-B: what a percent of the load covers besides the rate and the fuel surcharge is the fleet's to choose: charge kinds, comma separated ('' = none, as before). A driver's own choice wins
-- (NULL = the fleet's), and each line of a draft can be ticked otherwise (settlements.percent_choices).
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "percent_covers" TEXT NOT NULL DEFAULT '';
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "percent_covers" TEXT;
ALTER TABLE "settlements" ADD COLUMN IF NOT EXISTS "percent_choices" JSONB;
