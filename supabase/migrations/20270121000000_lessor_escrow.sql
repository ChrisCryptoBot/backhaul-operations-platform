-- Generated from prisma/migrations/20270121000000_lessor_escrow/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Settlements plan Phase 3 (2026-11-29): leased owner-operators, 49 CFR 376.12. Additive.
--
-- 1. Escrow interest, (k)(5). The rate an admin entered for a calendar quarter ("2026-Q3"), as a percent a year: at least the 91-day Treasury bill yield on the quarter's first day.
CREATE TABLE IF NOT EXISTS "escrow_interest_rates" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "quarter" TEXT NOT NULL,
  "rate" DECIMAL(6,3) NOT NULL,
  "entered_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "escrow_interest_rates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "escrow_interest_rates_quarter_check" CHECK ("quarter" ~ '^[0-9]{4}-Q[1-4]$'),
  CONSTRAINT "escrow_interest_rates_rate_check" CHECK ("rate" > 0 AND "rate" <= 25),
  CONSTRAINT "escrow_interest_rates_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "escrow_interest_rates_workspace_id_quarter_key" ON "escrow_interest_rates"("workspace_id", "quarter");

-- 2. The stretch of a quarter a final statement paid a driver interest for. Voiding the statement deletes it, so the stretch is owed again; the unique index keeps it from being paid twice.
CREATE TABLE IF NOT EXISTS "escrow_interest_claims" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "driver_id" TEXT NOT NULL,
  "settlement_id" TEXT NOT NULL,
  "quarter" TEXT NOT NULL,
  "from_on" DATE NOT NULL,
  "through_on" DATE NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "escrow_interest_claims_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "escrow_interest_claims_quarter_check" CHECK ("quarter" ~ '^[0-9]{4}-Q[1-4]$'),
  CONSTRAINT "escrow_interest_claims_span_check" CHECK ("through_on" >= "from_on"),
  CONSTRAINT "escrow_interest_claims_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "escrow_interest_claims_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "escrow_interest_claims_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "escrow_interest_claims_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlements"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "escrow_interest_claims_driver_id_quarter_from_on_key" ON "escrow_interest_claims"("driver_id", "quarter", "from_on");
CREATE INDEX IF NOT EXISTS "escrow_interest_claims_workspace_id_quarter_idx" ON "escrow_interest_claims"("workspace_id", "quarter");
CREATE INDEX IF NOT EXISTS "escrow_interest_claims_settlement_id_idx" ON "escrow_interest_claims"("settlement_id");

-- 3. Escrow back within 45 days of the lease ending, (k)(6): when a driver was taken out of service, and the day their lease ended (typed by a person; null = not known).
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "deactivated_at" TIMESTAMP(3);
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "lease_ended_on" DATE;

-- 4. Rated freight bill figures on a percent-paid contractor's statements, (g): off until the billing office turns it on for a driver.
ALTER TABLE "drivers" ADD COLUMN IF NOT EXISTS "freight_figures" BOOLEAN NOT NULL DEFAULT false;
