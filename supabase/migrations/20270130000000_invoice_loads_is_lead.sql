-- Generated from prisma/migrations/20270130000000_invoice_loads_is_lead/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Invoices review 2026-12-06, Phase 4.2: which load of an invoice stands for it in a list (Chris's OK, 2026-12-06, after measuring: at 100,000 invoices the Out list sent 4,007
-- binds on every read, one per load that is not an invoice's lead, and its Overdue filter 31,364, one per late load, just under Postgres's 32,767).
--
-- invoice_loads.is_lead: the first load of the invoice in line order (the lowest sort of its lines; a load with no line after those; then by load id), the rule
-- server/tl/queries.ts worked out over every shared invoice on each list read and server/tl/aging.ts per invoice. The database keeps it: the triggers below set it again for each
-- invoice a statement touched on invoice_loads (a load put on or taken off) or invoice_lines (a line added, moved, re-pointed or removed). So every writer gets it right (the desk,
-- an import, a script, a test fixture, and an older desk still running while this is rolled out), and a list reads it as a column instead of sending ids.

ALTER TABLE "invoice_loads" ADD COLUMN IF NOT EXISTS "is_lead" BOOLEAN NOT NULL DEFAULT false;

-- Sets is_lead on every load of the given invoices, and touches only the rows whose value changes. Each function pins its search_path (public, then pg_temp), so a caller's
-- search_path cannot point these names at other tables (Supabase Security Advisor; pg_restore runs with an empty search_path).
CREATE OR REPLACE FUNCTION invoice_loads_set_lead(invoice_ids TEXT[]) RETURNS void LANGUAGE sql SET search_path = public, pg_temp AS $$
  UPDATE "invoice_loads" il SET "is_lead" = (il."load_id" = w."lead")
  FROM (
    SELECT DISTINCT ON (x."invoice_id") x."invoice_id", x."load_id" AS "lead"
    FROM "invoice_loads" x
    LEFT JOIN LATERAL (SELECT min(y."sort") AS s FROM "invoice_lines" y WHERE y."invoice_id" = x."invoice_id" AND y."load_id" = x."load_id") m ON true
    WHERE x."invoice_id" = ANY(invoice_ids)
    ORDER BY x."invoice_id", m.s NULLS LAST, x."load_id"
  ) w
  WHERE il."invoice_id" = w."invoice_id" AND il."is_lead" IS DISTINCT FROM (il."load_id" = w."lead");
$$;

-- Once per statement, over the rows it changed (a bulk insert of 100,000 is one pass, not 100,000).
CREATE OR REPLACE FUNCTION invoice_loads_lead_touched() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM invoice_loads_set_lead(ARRAY(SELECT DISTINCT "invoice_id" FROM touched));
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION invoice_lines_lead_moved() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM invoice_loads_set_lead(ARRAY(SELECT "invoice_id" FROM touched UNION SELECT "invoice_id" FROM was));
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS "invoice_loads_lead_added" ON "invoice_loads";
CREATE TRIGGER "invoice_loads_lead_added" AFTER INSERT ON "invoice_loads" REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION invoice_loads_lead_touched();
DROP TRIGGER IF EXISTS "invoice_loads_lead_removed" ON "invoice_loads";
CREATE TRIGGER "invoice_loads_lead_removed" AFTER DELETE ON "invoice_loads" REFERENCING OLD TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION invoice_loads_lead_touched();
DROP TRIGGER IF EXISTS "invoice_lines_lead_added" ON "invoice_lines";
CREATE TRIGGER "invoice_lines_lead_added" AFTER INSERT ON "invoice_lines" REFERENCING NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION invoice_loads_lead_touched();
DROP TRIGGER IF EXISTS "invoice_lines_lead_removed" ON "invoice_lines";
CREATE TRIGGER "invoice_lines_lead_removed" AFTER DELETE ON "invoice_lines" REFERENCING OLD TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION invoice_loads_lead_touched();
DROP TRIGGER IF EXISTS "invoice_lines_lead_moved" ON "invoice_lines";
CREATE TRIGGER "invoice_lines_lead_moved" AFTER UPDATE ON "invoice_lines" REFERENCING OLD TABLE AS was NEW TABLE AS touched FOR EACH STATEMENT EXECUTE FUNCTION invoice_lines_lead_moved();

-- History: every invoice there is now.
SELECT invoice_loads_set_lead(ARRAY(SELECT DISTINCT "invoice_id" FROM "invoice_loads"));
