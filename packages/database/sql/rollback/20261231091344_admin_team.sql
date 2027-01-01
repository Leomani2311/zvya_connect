-- Rollback for migration 20261231091344_admin_team (admin invitations, scopes, temporary access).
--
-- Prisma has no down migrations; run this by hand, as the owner role, only after deploying an API
-- build from before the migration (the newer API reads these tables and columns):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20261231091344_admin_team.sql
--
-- Read before running: dropping the scope table WIDENS access. An admin who was limited to some
-- organisations can then reach every organisation their role allows, and a temporary admin no
-- longer expires. The first statement therefore suspends every admin who had a scope or an
-- expiry; a super admin reactivates the ones who should keep global access.
-- Pending invitations are lost (their links stop working); accepted ones already became admins.

BEGIN;

UPDATE "PlatformAdmin" SET "status" = 'SUSPENDED'
 WHERE "accessExpiresAt" IS NOT NULL OR EXISTS (SELECT 1 FROM "PlatformAdminScope" s WHERE s."adminId" = "PlatformAdmin"."id");

DROP TABLE IF EXISTS "PlatformAdminScope", "PlatformAdminInvitation";
ALTER TABLE "PlatformAdmin" DROP CONSTRAINT IF EXISTS "PlatformAdmin_super_never_expires",
  DROP COLUMN IF EXISTS "accessExpiresAt", DROP COLUMN IF EXISTS "lastActiveAt";

-- The self-check as it was in 20261231073024_business_templates.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting',
                           'Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion', 'OnboardingSession')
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

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261231091344_admin_team';

COMMIT;
