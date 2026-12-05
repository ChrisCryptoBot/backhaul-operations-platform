-- Generated from prisma/migrations/20270125000100_document_kind_osd_photo/migration.sql by apps/web/scripts/export-supabase.mjs. Do not edit here: change the Prisma migration and run npm run db:export-supabase.

-- Loads review 2026-12-05, Phase C: the desk offers "OS&D photo" as a document kind (lib/documents.ts DOC_KINDS, since efbc6d3), but the table's check never took it, so every
-- such upload was refused by the database. The check is the desk's list again (tests/claims.test.ts holds the two together).
ALTER TABLE "load_documents" DROP CONSTRAINT IF EXISTS "load_documents_kind_check";
ALTER TABLE "load_documents" ADD CONSTRAINT "load_documents_kind_check" CHECK ("kind" IN ('rate_con', 'pod', 'bol', 'instructions', 'lumper', 'receipt', 'osd_photo', 'other'));
