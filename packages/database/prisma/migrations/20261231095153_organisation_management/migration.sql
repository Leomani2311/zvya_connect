-- AlterTable
ALTER TABLE "Organisation" ADD COLUMN     "supportOwnerUserId" UUID;

-- CreateTable
CREATE TABLE "OrganisationStatusChange" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "fromStatus" "OrganisationStatus" NOT NULL,
    "toStatus" "OrganisationStatus" NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "actorUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganisationStatusChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganisationNote" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "authorUserId" UUID,
    "body" VARCHAR(2000) NOT NULL,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganisationNote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrganisationStatusChange_organisationId_createdAt_idx" ON "OrganisationStatusChange"("organisationId", "createdAt");

-- CreateIndex
CREATE INDEX "OrganisationNote_organisationId_createdAt_idx" ON "OrganisationNote"("organisationId", "createdAt");

-- AddForeignKey
ALTER TABLE "Organisation" ADD CONSTRAINT "Organisation_supportOwnerUserId_fkey" FOREIGN KEY ("supportOwnerUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationStatusChange" ADD CONSTRAINT "OrganisationStatusChange_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganisationNote" ADD CONSTRAINT "OrganisationNote_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Status history is evidence: append-only, like the audit logs ----------
CREATE TRIGGER zyva_append_only BEFORE UPDATE OR DELETE ON "OrganisationStatusChange" FOR EACH ROW EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only_truncate BEFORE TRUNCATE ON "OrganisationStatusChange" FOR EACH STATEMENT EXECUTE FUNCTION zyva_append_only();
ALTER TABLE "OrganisationStatusChange" ADD CONSTRAINT "OrganisationStatusChange_changes" CHECK ("fromStatus" <> "toStatus");

-- ---------- Row-level security ----------
-- Both name an organisation but belong to the admin console: no tenant context reads or writes them.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['OrganisationStatusChange', 'OrganisationNote'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_only ON %I USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass())', t);
  END LOOP;
END $$;

-- The startup self-check now covers both, and the status history's append-only trigger.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting',
                           'Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion', 'OnboardingSession',
                           'PlatformAdminScope', 'PlatformAdminInvitation', 'OrganisationStatusChange', 'OrganisationNote')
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

-- ---------- Backfill: status changes made before this table, from the platform audit log ----------
SET LOCAL app.rls_bypass = 'on';
DO $$ BEGIN
  IF to_regrole('zyva_system') IS NOT NULL AND pg_has_role(current_user, 'zyva_system', 'MEMBER') THEN SET LOCAL ROLE zyva_system; END IF;
END $$;
INSERT INTO "OrganisationStatusChange" ("id", "organisationId", "fromStatus", "toStatus", "reason", "actorUserId", "createdAt")
SELECT gen_random_uuid(), l."tenantId",
       CASE WHEN l."action" = 'platform.organisation_suspended' THEN 'ACTIVE' ELSE 'SUSPENDED' END::"OrganisationStatus",
       CASE WHEN l."action" = 'platform.organisation_suspended' THEN 'SUSPENDED' ELSE 'ACTIVE' END::"OrganisationStatus",
       LEFT(COALESCE(NULLIF(l."metadata"->>'reason', ''), 'Not recorded (before status history)'), 500),
       l."actorUserId", l."createdAt"
FROM "PlatformAuditLog" l
JOIN "Organisation" o ON o."id" = l."tenantId"
WHERE l."action" IN ('platform.organisation_suspended', 'platform.organisation_reactivated');
