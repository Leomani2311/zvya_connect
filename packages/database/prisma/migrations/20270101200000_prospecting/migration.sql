-- CreateEnum
CREATE TYPE "ProspectStatus" AS ENUM ('NEW', 'CONTACTED', 'NOT_INTERESTED', 'CONVERTED');

-- CreateTable
CREATE TABLE "PlacesConnection" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "keyEnc" TEXT NOT NULL,
    "keyHint" VARCHAR(8) NOT NULL,
    "requestCount" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlacesConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProspectList" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProspectList_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Prospect" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "listId" UUID NOT NULL,
    "placeId" VARCHAR(300) NOT NULL,
    "status" "ProspectStatus" NOT NULL DEFAULT 'NEW',
    "notes" VARCHAR(2000),
    "ownerUserId" UUID,
    "contactedAt" TIMESTAMP(3),
    "leadId" UUID,
    "convertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Prospect_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PlacesConnection_organisationId_key" ON "PlacesConnection"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "ProspectList_organisationId_id_key" ON "ProspectList"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ProspectList_organisationId_name_key" ON "ProspectList"("organisationId", "name");

-- CreateIndex
CREATE INDEX "Prospect_organisationId_placeId_idx" ON "Prospect"("organisationId", "placeId");

-- CreateIndex
CREATE INDEX "Prospect_organisationId_listId_status_idx" ON "Prospect"("organisationId", "listId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Prospect_organisationId_id_key" ON "Prospect"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Prospect_listId_placeId_key" ON "Prospect"("listId", "placeId");

-- AddForeignKey
ALTER TABLE "PlacesConnection" ADD CONSTRAINT "PlacesConnection_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProspectList" ADD CONSTRAINT "ProspectList_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_organisationId_listId_fkey" FOREIGN KEY ("organisationId", "listId") REFERENCES "ProspectList"("organisationId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


ALTER TABLE "PlacesConnection" ADD CONSTRAINT "PlacesConnection_rules" CHECK ("requestCount" >= 0 AND length("keyEnc") > 0);
ALTER TABLE "ProspectList" ADD CONSTRAINT "ProspectList_name_check" CHECK (length(trim("name")) > 0);
-- A converted prospect points at its lead; no other status does.
ALTER TABLE "Prospect" ADD CONSTRAINT "Prospect_converted_check" CHECK (("status" = 'CONVERTED') = ("leadId" IS NOT NULL) AND length("placeId") > 0);

-- Tenant isolation, like every tenant-owned table.
ALTER TABLE "PlacesConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PlacesConnection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PlacesConnection" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "ProspectList" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProspectList" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "ProspectList" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "Prospect" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Prospect" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Prospect" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
