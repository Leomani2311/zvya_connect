-- Rollback for migration 20270101141543_company_knowledge.
--
-- Run by hand, as the owner role, only after deploying an API build from before the migration
-- (Sprint 7):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20270101141543_company_knowledge.sql
--
-- Drops what organisations entered as company knowledge: export it first if it matters. Starter and
-- AI-drafted message templates stay, as ordinary templates.

BEGIN;

DROP TABLE IF EXISTS "CompanyKnowledge";
DROP INDEX IF EXISTS "MessageTemplate_starter";
ALTER TABLE "MessageTemplate" DROP COLUMN IF EXISTS "starterKey", DROP COLUMN IF EXISTS "aiDrafted";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270101141543_company_knowledge';

COMMIT;
