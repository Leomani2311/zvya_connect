-- AI connections: a business may use Zyva's AI or its own Anthropic, OpenAI or Google key. Additive only.
-- CreateEnum
CREATE TYPE "AiProvider" AS ENUM ('ANTHROPIC', 'OPENAI', 'GOOGLE');

-- CreateTable
CREATE TABLE "AiProviderKey" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "provider" "AiProvider" NOT NULL,
    "keyEnc" TEXT NOT NULL,
    "keyHint" VARCHAR(8) NOT NULL,
    "model" VARCHAR(120) NOT NULL,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiProviderKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiSettings" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "provider" "AiProvider",
    "replySuggestions" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AiProviderKey_organisationId_provider_key" ON "AiProviderKey"("organisationId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "AiSettings_organisationId_key" ON "AiSettings"("organisationId");

-- AddForeignKey
ALTER TABLE "AiProviderKey" ADD CONSTRAINT "AiProviderKey_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiSettings" ADD CONSTRAINT "AiSettings_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Tenant isolation, as for every organisation-owned table.
ALTER TABLE "AiProviderKey" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiProviderKey" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AiProviderKey" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "AiSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AiSettings" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
