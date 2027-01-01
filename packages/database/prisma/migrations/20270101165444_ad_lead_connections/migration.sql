-- CreateEnum
CREATE TYPE "AdPlatform" AS ENUM ('GOOGLE_ADS');

-- CreateTable
CREATE TABLE "AdLeadConnection" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "platform" "AdPlatform" NOT NULL,
    "keyHash" CHAR(64) NOT NULL,
    "keyHint" VARCHAR(8) NOT NULL,
    "sourceName" VARCHAR(80) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "leadCount" INTEGER NOT NULL DEFAULT 0,
    "lastLeadAt" TIMESTAMP(3),
    "lastTestAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdLeadConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdLeadReceipt" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "externalId" VARCHAR(200) NOT NULL,
    "leadId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdLeadReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AdLeadConnection_organisationId_platform_key" ON "AdLeadConnection"("organisationId", "platform");

-- CreateIndex
CREATE INDEX "AdLeadReceipt_organisationId_idx" ON "AdLeadReceipt"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "AdLeadReceipt_connectionId_externalId_key" ON "AdLeadReceipt"("connectionId", "externalId");

-- AddForeignKey
ALTER TABLE "AdLeadConnection" ADD CONSTRAINT "AdLeadConnection_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdLeadReceipt" ADD CONSTRAINT "AdLeadReceipt_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "AdLeadConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AdLeadConnection" ADD CONSTRAINT "AdLeadConnection_rules" CHECK (
  "keyHash" ~ '^[0-9a-f]{64}$' AND "leadCount" >= 0 AND length(trim("sourceName")) > 0
);
-- A receipt belongs to its connection's organisation.
ALTER TABLE "AdLeadConnection" ADD CONSTRAINT "AdLeadConnection_id_org_key" UNIQUE ("id", "organisationId");
ALTER TABLE "AdLeadReceipt" ADD CONSTRAINT "AdLeadReceipt_connection_org_fkey" FOREIGN KEY ("connectionId", "organisationId") REFERENCES "AdLeadConnection"("id", "organisationId") ON DELETE CASCADE;

-- Tenant isolation, like every tenant-owned table.
ALTER TABLE "AdLeadConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AdLeadConnection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AdLeadConnection" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "AdLeadReceipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AdLeadReceipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "AdLeadReceipt" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
