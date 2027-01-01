-- AlterTable
ALTER TABLE "MessageTemplate" ADD COLUMN     "aiDrafted" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "starterKey" VARCHAR(60);

-- CreateTable
CREATE TABLE "CompanyKnowledge" (
    "organisationId" UUID NOT NULL,
    "displayName" VARCHAR(120),
    "about" VARCHAR(2000) NOT NULL DEFAULT '',
    "customers" VARCHAR(1500) NOT NULL DEFAULT '',
    "offers" JSONB NOT NULL DEFAULT '[]',
    "faqs" JSONB NOT NULL DEFAULT '[]',
    "proof" JSONB NOT NULL DEFAULT '[]',
    "tone" VARCHAR(300) NOT NULL DEFAULT '',
    "avoid" VARCHAR(1000) NOT NULL DEFAULT '',
    "website" VARCHAR(300),
    "bookingLink" VARCHAR(300),
    "phone" VARCHAR(20),
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CompanyKnowledge_pkey" PRIMARY KEY ("organisationId")
);

-- AddForeignKey
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Sane values ----------
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_lists" CHECK (
  jsonb_typeof("offers") = 'array' AND jsonb_array_length("offers") <= 30
  AND jsonb_typeof("faqs") = 'array' AND jsonb_array_length("faqs") <= 30
  AND jsonb_typeof("proof") = 'array' AND jsonb_array_length("proof") <= 20);
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_links" CHECK (
  ("website" IS NULL OR "website" ~ '^https?://') AND ("bookingLink" IS NULL OR "bookingLink" ~ '^https?://'));
ALTER TABLE "CompanyKnowledge" ADD CONSTRAINT "CompanyKnowledge_version" CHECK ("version" >= 1);

-- A starter template is added to a workspace once.
CREATE UNIQUE INDEX "MessageTemplate_starter" ON "MessageTemplate" ("organisationId", "starterKey") WHERE "starterKey" IS NOT NULL;

-- ---------- Row-level security: each organisation reads and writes its own ----------
ALTER TABLE "CompanyKnowledge" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CompanyKnowledge" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "CompanyKnowledge" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
