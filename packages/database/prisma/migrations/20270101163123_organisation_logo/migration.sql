-- CreateTable
CREATE TABLE "OrganisationLogo" (
    "organisationId" UUID NOT NULL,
    "contentType" VARCHAR(20) NOT NULL,
    "data" BYTEA NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationLogo_pkey" PRIMARY KEY ("organisationId")
);

-- AddForeignKey
ALTER TABLE "OrganisationLogo" ADD CONSTRAINT "OrganisationLogo_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Only images the browser shows safely (no SVG: it can carry scripts), and never more than 512 KB.
ALTER TABLE "OrganisationLogo" ADD CONSTRAINT "OrganisationLogo_rules" CHECK (
  "contentType" IN ('image/png', 'image/jpeg', 'image/webp')
  AND "byteSize" = octet_length("data") AND "byteSize" BETWEEN 1 AND 524288
  AND "version" >= 1 AND "sha256" ~ '^[0-9a-f]{64}$'
);

-- Tenant isolation, like every tenant-owned table.
ALTER TABLE "OrganisationLogo" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OrganisationLogo" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "OrganisationLogo" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
