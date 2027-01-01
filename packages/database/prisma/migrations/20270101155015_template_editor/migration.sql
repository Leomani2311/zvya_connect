-- Template editor (Sprint T1): LinkedIn and call-script templates (copied out, never sent), stages,
-- AI instructions, email rich text, a product for {{product_name}}, and draft/published versions.
-- Customers gain a company name for {{company_name}}.
--
-- Existing templates keep working unchanged: they are PUBLISHED version 1, plain text, and their
-- channel keeps its value in the new TemplateChannel type.
-- Rollback: packages/database/sql/rollback/20270101155015_template_editor.sql

-- CreateEnum
CREATE TYPE "TemplateChannel" AS ENUM ('WHATSAPP', 'EMAIL', 'SMS', 'LINKEDIN', 'CALL');
CREATE TYPE "TemplateStage" AS ENUM ('INTRODUCTION', 'ICEBREAKER', 'FOLLOW_UP', 'CLOSING');
CREATE TYPE "TemplateStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN "companyName" VARCHAR(200);

-- The template channel was a ConsentChannel limited to WHATSAPP, EMAIL and SMS by the API; the cast
-- keeps each value (and fails loudly on anything else, such as PHONE).
ALTER TABLE "MessageTemplate" ALTER COLUMN "channel" TYPE "TemplateChannel" USING ("channel"::text::"TemplateChannel");

ALTER TABLE "MessageTemplate" ADD COLUMN     "aiInstructions" VARCHAR(1000) NOT NULL DEFAULT '',
ADD COLUMN     "draft" JSONB,
ADD COLUMN     "productId" UUID,
ADD COLUMN     "publishedAt" TIMESTAMP(3),
ADD COLUMN     "publishedVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "richText" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "stage" "TemplateStage",
ADD COLUMN     "status" "TemplateStatus" NOT NULL DEFAULT 'PUBLISHED';

-- ---------- Sane values ----------
ALTER TABLE "MessageTemplate" ADD CONSTRAINT "MessageTemplate_versions" CHECK (
  "revision" >= 1
  AND (("status" = 'DRAFT' AND "publishedVersion" = 0 AND "draft" IS NULL) OR ("status" = 'PUBLISHED' AND "publishedVersion" >= 1))
  AND ("draft" IS NULL OR jsonb_typeof("draft") = 'object'));
-- Rich text is for email; LinkedIn messages and call scripts have no provider template.
ALTER TABLE "MessageTemplate" ADD CONSTRAINT "MessageTemplate_channel_rules" CHECK (
  (NOT "richText" OR "channel" = 'EMAIL')
  AND ("channel" NOT IN ('LINKEDIN', 'CALL') OR "providerTemplate" IS NULL));
