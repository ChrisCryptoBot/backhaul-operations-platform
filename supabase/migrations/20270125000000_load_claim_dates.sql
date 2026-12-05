-- Generated from prisma/migrations/20270125000000_load_claim_dates/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Loads review 2026-12-05, Phase C (L6): an OS&D claim proves the 49 CFR Part 370 dates it shows. Each claim gets its own successive file number per desk (370.5(b); CL-0001,
-- Chris 2026-12-05), and the day it was acknowledged (370.5(a)), decided (paid, declined or a firm offer, 370.9(a)) and the last written status letter (each 60 days past the
-- 120, 370.9(a)) are stamped, never guessed: a claim already acknowledged or decided before this keeps those dates blank ("not recorded"). A removed claim is kept, hidden, so
-- its number is never given again and the claim file stays.
ALTER TABLE "load_claims" ADD COLUMN IF NOT EXISTS "claim_number" TEXT;
ALTER TABLE "load_claims" ADD COLUMN IF NOT EXISTS "acknowledged_at" TIMESTAMP(3);
ALTER TABLE "load_claims" ADD COLUMN IF NOT EXISTS "decided_at" TIMESTAMP(3);
ALTER TABLE "load_claims" ADD COLUMN IF NOT EXISTS "status_advised_at" TIMESTAMP(3);
ALTER TABLE "load_claims" ADD COLUMN IF NOT EXISTS "removed_at" TIMESTAMP(3);

-- The claims already on file are numbered in the order they were received, per desk.
UPDATE "load_claims" c
SET "claim_number" = 'CL-' || CASE WHEN r.n < 10000 THEN lpad(r.n::text, 4, '0') ELSE r.n::text END
FROM (SELECT "id", row_number() OVER (PARTITION BY "workspace_id" ORDER BY "opened_at", "created_at", "id") AS n FROM "load_claims") r
WHERE r."id" = c."id" AND c."claim_number" IS NULL;

ALTER TABLE "load_claims" ALTER COLUMN "claim_number" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "load_claims_workspace_id_claim_number_key" ON "load_claims"("workspace_id", "claim_number");
