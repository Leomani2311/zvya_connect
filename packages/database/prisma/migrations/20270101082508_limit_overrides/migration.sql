-- CreateTable
CREATE TABLE "OrganisationLimitOverride" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "limitKey" VARCHAR(40) NOT NULL,
    "extra" INTEGER NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "createdByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedByUserId" UUID,
    "revokeReason" VARCHAR(500),

    CONSTRAINT "OrganisationLimitOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrganisationLimitOverride_organisationId_limitKey_idx" ON "OrganisationLimitOverride"("organisationId", "limitKey");

-- AddForeignKey
ALTER TABLE "OrganisationLimitOverride" ADD CONSTRAINT "OrganisationLimitOverride_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Rules the application also checks, kept by the database too ----------
ALTER TABLE "OrganisationLimitOverride" ADD CONSTRAINT "OrganisationLimitOverride_extra" CHECK ("extra" BETWEEN 1 AND 1000000);
ALTER TABLE "OrganisationLimitOverride" ADD CONSTRAINT "OrganisationLimitOverride_key" CHECK ("limitKey" ~ '^[a-z][a-zA-Z0-9]{1,39}$');
ALTER TABLE "OrganisationLimitOverride" ADD CONSTRAINT "OrganisationLimitOverride_revoked" CHECK (("revokedAt" IS NULL) = ("revokeReason" IS NULL));

-- ---------- Row-level security ----------
-- The organisation reads its own overrides (its limit checks run in its context); only the
-- system context (admin console) adds or revokes them.
ALTER TABLE "OrganisationLimitOverride" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OrganisationLimitOverride" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON "OrganisationLimitOverride" FOR SELECT USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
CREATE POLICY platform_only ON "OrganisationLimitOverride" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());

-- The start-up self-check now covers it.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting',
                           'Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion', 'OnboardingSession',
                           'PlatformAdminScope', 'PlatformAdminInvitation', 'OrganisationStatusChange', 'OrganisationNote', 'OrganisationLimitOverride')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
