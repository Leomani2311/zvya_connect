-- AlterTable
ALTER TABLE "PlatformAdmin" ADD COLUMN     "accessExpiresAt" TIMESTAMP(3),
ADD COLUMN     "lastActiveAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "PlatformAdminScope" (
    "id" UUID NOT NULL,
    "adminId" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformAdminScope_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformAdminInvitation" (
    "id" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "superAdmin" BOOLEAN NOT NULL DEFAULT false,
    "roleId" UUID,
    "organisationIds" UUID[],
    "accessExpiresAt" TIMESTAMP(3),
    "tokenHash" VARCHAR(128) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "invitedById" UUID NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "acceptedUserId" UUID,
    "revokedAt" TIMESTAMP(3),
    "revokedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformAdminInvitation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PlatformAdminScope_organisationId_idx" ON "PlatformAdminScope"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformAdminScope_adminId_organisationId_key" ON "PlatformAdminScope"("adminId", "organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformAdminInvitation_tokenHash_key" ON "PlatformAdminInvitation"("tokenHash");

-- CreateIndex
CREATE INDEX "PlatformAdminInvitation_email_idx" ON "PlatformAdminInvitation"("email");

-- AddForeignKey
ALTER TABLE "PlatformAdminScope" ADD CONSTRAINT "PlatformAdminScope_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "PlatformAdmin"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformAdminScope" ADD CONSTRAINT "PlatformAdminScope_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformAdminInvitation" ADD CONSTRAINT "PlatformAdminInvitation_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "PlatformRole"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------- Rules the application also checks ----------
-- Super admins are never temporary or limited to some organisations (they manage everything).
ALTER TABLE "PlatformAdmin" ADD CONSTRAINT "PlatformAdmin_super_never_expires" CHECK (NOT "superAdmin" OR "accessExpiresAt" IS NULL);
ALTER TABLE "PlatformAdminInvitation" ADD CONSTRAINT "PlatformAdminInvitation_access" CHECK (
  ("superAdmin" AND "roleId" IS NULL AND "accessExpiresAt" IS NULL AND cardinality("organisationIds") = 0) OR NOT "superAdmin");
-- One pending invitation per email: inviting again revokes the earlier one in the same transaction.
CREATE UNIQUE INDEX "PlatformAdminInvitation_one_pending" ON "PlatformAdminInvitation"("email") WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL;

-- ---------- Row-level security ----------
-- Admin team tables: only the system context (admin console, invitation acceptance) reads or writes.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['PlatformAdminScope', 'PlatformAdminInvitation'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_only ON %I USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass())', t);
  END LOOP;
END $$;

-- The startup self-check now also covers the admin team tables.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting',
                           'Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion', 'OnboardingSession',
                           'PlatformAdminScope', 'PlatformAdminInvitation')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
