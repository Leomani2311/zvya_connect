-- Rollback for migration 20270101152331_knowledge_products_stories (Sprint K1: knowledge tabs).
--
-- Run by hand, as the owner role, only after deploying an API build from before the migration
-- (commit 27117bf):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20270101152331_knowledge_products_stories.sql
--
-- What comes back: the draft's products as `offers` (name, description, price) and its stories as
-- `proof` (the story text), at most 30 and 20 as the old limits allow, in their order.
-- What is lost: the new company fields (industry, size, LinkedIn, details), products' value
-- propositions, pain points and features, stories' titles, customers and outcomes, and every
-- published version. The older build uses the draft directly, so unpublished changes go live.

BEGIN;

DO $$
DECLARE separated boolean := to_regprocedure('zyva_role_separation()') IS NOT NULL;
BEGIN
  ALTER TABLE "CompanyKnowledge" ADD COLUMN "offers" JSONB NOT NULL DEFAULT '[]', ADD COLUMN "proof" JSONB NOT NULL DEFAULT '[]';
  IF separated THEN EXECUTE 'SET LOCAL ROLE zyva_system'; ELSE PERFORM set_config('app.rls_bypass', 'on', true); END IF;
  UPDATE "CompanyKnowledge" k SET
    "offers" = coalesce((SELECT jsonb_agg(jsonb_build_object('name', p."name", 'description', left(p."description", 500), 'price', p."price") ORDER BY p."position")
      FROM (SELECT * FROM "KnowledgeProduct" WHERE "organisationId" = k."organisationId" ORDER BY "position" LIMIT 30) p), '[]'::jsonb),
    "proof" = coalesce((SELECT jsonb_agg(jsonb_build_object('text', left(s."story", 500)) ORDER BY s."position")
      FROM (SELECT * FROM "KnowledgeStory" WHERE "organisationId" = k."organisationId" ORDER BY "position" LIMIT 20) s), '[]'::jsonb);
  IF separated THEN EXECUTE 'RESET ROLE'; ELSE PERFORM set_config('app.rls_bypass', '', true); END IF;
END $$;

DROP TABLE "KnowledgePublication";
DROP FUNCTION zyva_knowledge_publication_frozen();
DROP TABLE "KnowledgeStory";
DROP TABLE "KnowledgeProduct";
DROP TYPE "KnowledgeStoryKind";

ALTER TABLE "CompanyKnowledge" DROP CONSTRAINT "CompanyKnowledge_lists", DROP CONSTRAINT "CompanyKnowledge_company", DROP CONSTRAINT "CompanyKnowledge_revisions", DROP CONSTRAINT "CompanyKnowledge_version";
-- Rows made by adding a product, whose company fields were never saved, count as saved once.
DO $$
DECLARE separated boolean := to_regprocedure('zyva_role_separation()') IS NOT NULL;
BEGIN
  IF separated THEN EXECUTE 'SET LOCAL ROLE zyva_system'; ELSE PERFORM set_config('app.rls_bypass', 'on', true); END IF;
  UPDATE "CompanyKnowledge" SET "version" = 1 WHERE "version" = 0;
  IF separated THEN EXECUTE 'RESET ROLE'; ELSE PERFORM set_config('app.rls_bypass', '', true); END IF;
END $$;
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_version" CHECK ("version" >= 1);
ALTER TABLE "CompanyKnowledge" DROP COLUMN "industry", DROP COLUMN "companySize", DROP COLUMN "linkedin", DROP COLUMN "details", DROP COLUMN "revision", DROP COLUMN "publishedRevision";
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_lists" CHECK (
  jsonb_typeof("offers") = 'array' AND jsonb_array_length("offers") <= 30
  AND jsonb_typeof("faqs") = 'array' AND jsonb_array_length("faqs") <= 30
  AND jsonb_typeof("proof") = 'array' AND jsonb_array_length("proof") <= 20);

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270101152331_knowledge_products_stories';

COMMIT;
