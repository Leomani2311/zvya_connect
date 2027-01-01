-- Rollback for migration 20270101082508_limit_overrides (per-organisation limit overrides).
--
-- Prisma has no down migrations; run this by hand, as the owner role, only after deploying an API
-- build from before the migration (the newer API reads this table):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20270101082508_limit_overrides.sql
--
-- Loses: every limit override, so organisations fall back to their plan's limits at once. The
-- platform audit log keeps a record of each override granted and revoked.

BEGIN;

DROP TABLE IF EXISTS "OrganisationLimitOverride";

-- The self-check as it was in 20261231095153_organisation_management.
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

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270101082508_limit_overrides';

COMMIT;
