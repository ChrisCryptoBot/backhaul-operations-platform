-- Generated from prisma/migrations/20270124000000_statement_questions/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Settlements plan Phase 6 (2026-11-29): a driver questions a line of their pay statement from the phone (Q8). The desk keeps each question in its own queue on Settlements, seen only by
-- the billing office (Q-D), answered by anyone with the billing grant, and the answer goes back to the phone. A caution only: an open question never holds the payout.
CREATE TABLE IF NOT EXISTS "statement_questions" (
  "id" TEXT NOT NULL,
  "workspace_id" TEXT NOT NULL,
  "settlement_id" TEXT NOT NULL,
  "driver_id" TEXT NOT NULL,
  "bridge_id" TEXT NOT NULL,
  "line_label" TEXT NOT NULL,
  "line_cents" INTEGER,
  "note" TEXT NOT NULL,
  "asked_at" TIMESTAMP(3) NOT NULL,
  "answer" TEXT,
  "answered_at" TIMESTAMP(3),
  "answered_by" TEXT,
  "answer_sent_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "statement_questions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "statement_questions_note_check" CHECK (char_length("note") BETWEEN 1 AND 500),
  CONSTRAINT "statement_questions_answer_check" CHECK ("answer" IS NULL OR char_length("answer") BETWEEN 1 AND 1000),
  CONSTRAINT "statement_questions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "statement_questions_settlement_id_fkey" FOREIGN KEY ("settlement_id") REFERENCES "settlements"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "statement_questions_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "drivers"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "statement_questions_bridge_id_key" ON "statement_questions"("bridge_id");
CREATE INDEX IF NOT EXISTS "statement_questions_workspace_id_answered_at_idx" ON "statement_questions"("workspace_id", "answered_at");
CREATE INDEX IF NOT EXISTS "statement_questions_settlement_id_idx" ON "statement_questions"("settlement_id");
