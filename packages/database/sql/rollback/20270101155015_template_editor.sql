-- Rollback for migration 20270101155015_template_editor (Sprint T1: template editor).
--
-- Run by hand, as the owner role, only after deploying an API build from before the migration
-- (commit c814c9b):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20270101155015_template_editor.sql
--
-- Refuses while LinkedIn or call-script templates exist: the older build cannot hold them. They
-- are never sent, so nothing refers to them; export what matters and delete them first:
--   DELETE FROM "MessageTemplate" WHERE "channel" IN ('LINKEDIN', 'CALL');
-- Then:
-- - templates never published (DRAFT) are archived, because the older build would send them;
-- - unpublished edits (draft), stages, AI instructions and products are dropped;
-- - rich-text email templates keep their text, and are sent as plain text with the ** and _ marks;
-- - customers' company names are dropped.

BEGIN;

DO $$
DECLARE separated boolean := to_regprocedure('zyva_role_separation()') IS NOT NULL;
DECLARE manual integer;
BEGIN
  IF separated THEN EXECUTE 'SET LOCAL ROLE zyva_system'; ELSE PERFORM set_config('app.rls_bypass', 'on', true); END IF;
  SELECT count(*) INTO manual FROM "MessageTemplate" WHERE "channel" IN ('LINKEDIN', 'CALL');
  IF manual > 0 THEN
    RAISE EXCEPTION '% LinkedIn or call-script templates exist: delete them first (see the top of this file)', manual;
  END IF;
  UPDATE "MessageTemplate" SET "archivedAt" = coalesce("archivedAt", CURRENT_TIMESTAMP) WHERE "status" = 'DRAFT';
  IF separated THEN EXECUTE 'RESET ROLE'; ELSE PERFORM set_config('app.rls_bypass', '', true); END IF;
END $$;

ALTER TABLE "MessageTemplate" DROP CONSTRAINT "MessageTemplate_versions", DROP CONSTRAINT "MessageTemplate_channel_rules";
ALTER TABLE "MessageTemplate" DROP COLUMN "aiInstructions", DROP COLUMN "draft", DROP COLUMN "productId", DROP COLUMN "publishedAt",
  DROP COLUMN "publishedVersion", DROP COLUMN "revision", DROP COLUMN "richText", DROP COLUMN "stage", DROP COLUMN "status";
ALTER TABLE "MessageTemplate" ALTER COLUMN "channel" TYPE "ConsentChannel" USING ("channel"::text::"ConsentChannel");
ALTER TABLE "Customer" DROP COLUMN "companyName";
DROP TYPE "TemplateStatus";
DROP TYPE "TemplateStage";
DROP TYPE "TemplateChannel";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270101155015_template_editor';

COMMIT;
