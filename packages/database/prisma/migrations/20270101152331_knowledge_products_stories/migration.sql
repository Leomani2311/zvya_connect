-- Company knowledge in tabs (Sprint K1): company details, products and customer stories as their
-- own rows, and draft/published versions. Templates and AI use only the published copy.
--
-- Existing knowledge is kept: offers become products, results become stories, and every existing
-- row is published as version 1, so templates that send today keep sending the same text.
-- Rollback: packages/database/sql/rollback/20270101152331_knowledge_products_stories.sql

-- CreateEnum
CREATE TYPE "KnowledgeStoryKind" AS ENUM ('CASE_STUDY', 'TESTIMONIAL', 'RESULT');

-- AlterTable (offers and proof are dropped further down, once they are copied)
ALTER TABLE "CompanyKnowledge"
ADD COLUMN     "companySize" VARCHAR(20),
ADD COLUMN     "details" VARCHAR(4000) NOT NULL DEFAULT '',
ADD COLUMN     "industry" VARCHAR(120) NOT NULL DEFAULT '',
ADD COLUMN     "linkedin" VARCHAR(300),
ADD COLUMN     "publishedRevision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "KnowledgeProduct" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" VARCHAR(1000) NOT NULL DEFAULT '',
    "price" VARCHAR(60) NOT NULL DEFAULT '',
    "valueProposition" VARCHAR(500) NOT NULL DEFAULT '',
    "painPoints" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "features" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "position" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeStory" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "kind" "KnowledgeStoryKind" NOT NULL,
    "title" VARCHAR(120) NOT NULL DEFAULT '',
    "customer" VARCHAR(120) NOT NULL DEFAULT '',
    "story" VARCHAR(2000) NOT NULL,
    "outcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "position" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeStory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgePublication" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "content" JSONB NOT NULL,
    "publishedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnowledgePublication_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "KnowledgeProduct_organisationId_position_idx" ON "KnowledgeProduct"("organisationId", "position");
CREATE UNIQUE INDEX "KnowledgeProduct_organisationId_id_key" ON "KnowledgeProduct"("organisationId", "id");
CREATE INDEX "KnowledgeStory_organisationId_position_idx" ON "KnowledgeStory"("organisationId", "position");
CREATE UNIQUE INDEX "KnowledgeStory_organisationId_id_key" ON "KnowledgeStory"("organisationId", "id");
CREATE UNIQUE INDEX "KnowledgePublication_organisationId_version_key" ON "KnowledgePublication"("organisationId", "version");

-- AddForeignKey
ALTER TABLE "KnowledgeProduct" ADD CONSTRAINT "KnowledgeProduct_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "KnowledgeStory" ADD CONSTRAINT "KnowledgeStory_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "KnowledgePublication" ADD CONSTRAINT "KnowledgePublication_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Keep what was entered ----------
-- The tables are under row-level security, which applies to the owner too: with role separation the
-- owner acts as zyva_system (docs/DATABASE_ROLES.md), otherwise the bypass setting applies. Without
-- this the copy would see no rows. Both are undone before the schema changes below.
DO $$
DECLARE separated boolean := to_regprocedure('zyva_role_separation()') IS NOT NULL;
BEGIN
  IF separated THEN EXECUTE 'SET LOCAL ROLE zyva_system'; ELSE PERFORM set_config('app.rls_bypass', 'on', true); END IF;

  -- Offers become products, in the same order.
  INSERT INTO "KnowledgeProduct" ("id", "organisationId", "name", "description", "price", "position", "updatedAt")
  SELECT gen_random_uuid(), k."organisationId", left(o.value->>'name', 120), left(coalesce(o.value->>'description', ''), 1000), left(coalesce(o.value->>'price', ''), 60), o.ordinality::int, CURRENT_TIMESTAMP
  FROM "CompanyKnowledge" k CROSS JOIN LATERAL jsonb_array_elements(k."offers") WITH ORDINALITY AS o(value, ordinality)
  WHERE coalesce(o.value->>'name', '') <> '';

  -- Results and reviews become stories of kind RESULT.
  INSERT INTO "KnowledgeStory" ("id", "organisationId", "kind", "story", "position", "updatedAt")
  SELECT gen_random_uuid(), k."organisationId", 'RESULT', left(p.value->>'text', 2000), p.ordinality::int, CURRENT_TIMESTAMP
  FROM "CompanyKnowledge" k CROSS JOIN LATERAL jsonb_array_elements(k."proof") WITH ORDINALITY AS p(value, ordinality)
  WHERE coalesce(p.value->>'text', '') <> '';

  -- Knowledge in use today was live as soon as it was saved: publish it as version 1, unchanged.
  -- The shape is PublishedKnowledge in apps/api/src/modules/knowledge/knowledge.ts.
  INSERT INTO "KnowledgePublication" ("id", "organisationId", "version", "revision", "content", "publishedByUserId")
  SELECT gen_random_uuid(), k."organisationId", 1, 1, jsonb_build_object(
    'displayName', k."displayName", 'industry', '', 'companySize', NULL, 'linkedin', NULL,
    'about', k."about", 'details', '', 'customers', k."customers", 'faqs', k."faqs", 'tone', k."tone", 'avoid', k."avoid",
    'website', k."website", 'bookingLink', k."bookingLink", 'phone', k."phone",
    'products', coalesce((SELECT jsonb_agg(jsonb_build_object('id', p."id", 'name', p."name", 'description', p."description", 'price', p."price", 'valueProposition', '', 'painPoints', '[]'::jsonb, 'features', '[]'::jsonb) ORDER BY p."position")
      FROM "KnowledgeProduct" p WHERE p."organisationId" = k."organisationId"), '[]'::jsonb),
    'stories', coalesce((SELECT jsonb_agg(jsonb_build_object('id', s."id", 'kind', s."kind", 'title', '', 'customer', '', 'story', s."story", 'outcomes', '[]'::jsonb) ORDER BY s."position")
      FROM "KnowledgeStory" s WHERE s."organisationId" = k."organisationId"), '[]'::jsonb)
  ), k."updatedByUserId"
  FROM "CompanyKnowledge" k;
  UPDATE "CompanyKnowledge" SET "revision" = 1, "publishedRevision" = 1;

  IF separated THEN EXECUTE 'RESET ROLE'; ELSE PERFORM set_config('app.rls_bypass', '', true); END IF;
END $$;

ALTER TABLE "CompanyKnowledge" DROP CONSTRAINT "CompanyKnowledge_lists";
ALTER TABLE "CompanyKnowledge" DROP COLUMN "offers", DROP COLUMN "proof";

-- ---------- Sane values ----------
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_lists" CHECK (jsonb_typeof("faqs") = 'array' AND jsonb_array_length("faqs") <= 30);
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_company" CHECK (
  ("companySize" IS NULL OR "companySize" IN ('1-10', '11-50', '51-200', '201-500', '501-1000', '1000+'))
  AND ("linkedin" IS NULL OR "linkedin" ~ '^https://([a-z]{2,3}\.)?linkedin\.com/'));
-- version 0: the company fields were never saved (the row was made when a product or story was
-- first added), so a form loaded before then may still save without a conflict.
ALTER TABLE "CompanyKnowledge" DROP CONSTRAINT "CompanyKnowledge_version";
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_version" CHECK ("version" >= 0);
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_revisions" CHECK ("revision" >= 1 AND "publishedRevision" >= 0 AND "publishedRevision" <= "revision");
ALTER TABLE "KnowledgeProduct" ADD CONSTRAINT "KnowledgeProduct_values" CHECK (
  length(trim("name")) >= 2 AND "version" >= 1
  AND "painPoints" IS NOT NULL AND cardinality("painPoints") <= 10
  AND "features" IS NOT NULL AND cardinality("features") <= 15);
ALTER TABLE "KnowledgeStory" ADD CONSTRAINT "KnowledgeStory_values" CHECK (
  length(trim("story")) >= 3 AND "version" >= 1
  AND "outcomes" IS NOT NULL AND cardinality("outcomes") <= 10);
ALTER TABLE "KnowledgePublication" ADD CONSTRAINT "KnowledgePublication_values" CHECK ("version" >= 1 AND "revision" >= 1 AND jsonb_typeof("content") = 'object');

-- A publication is a record of what templates and AI used: it is never changed.
CREATE FUNCTION zyva_knowledge_publication_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published company knowledge cannot be changed: publish a new version' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER zyva_knowledge_publication_frozen BEFORE UPDATE ON "KnowledgePublication" FOR EACH ROW EXECUTE FUNCTION zyva_knowledge_publication_frozen();

-- ---------- Row-level security: each organisation reads and writes its own ----------
ALTER TABLE "KnowledgeProduct" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KnowledgeProduct" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "KnowledgeProduct" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "KnowledgeStory" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KnowledgeStory" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "KnowledgeStory" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "KnowledgePublication" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KnowledgePublication" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "KnowledgePublication" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
