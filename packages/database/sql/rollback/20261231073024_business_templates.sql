-- Rollback for migration 20261231073024_business_templates (template-first onboarding).
--
-- Prisma has no down migrations; run this by hand, as the owner role, only after deploying an API
-- build from before the migration (the newer API reads these tables):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20261231073024_business_templates.sql
--
-- What it keeps: every organisation, member, branch, pipeline, stage, lead source, custom role and
-- automation rule that onboarding created. They are ordinary rows and keep working; only the
-- template bookkeeping (which template, modules, workflow presets, onboarding progress) is removed.
-- Organisations created from a template then behave like ones created before templates: every
-- feature the platform switches allow is on.
--
-- What it loses: the catalogue and any templates or versions admins created, organisation
-- profiles (business size, address, configuration snapshot) and onboarding sessions. Take a
-- snapshot first if those matter.

BEGIN;

DROP TABLE IF EXISTS "OrganisationWorkflow", "OrganisationModule", "OrganisationProfile", "OnboardingSession",
  "BusinessCategory", "BusinessTemplateVersion", "BusinessTemplate", "Industry", "BusinessSizeProfile", "PlatformModule";
DROP FUNCTION IF EXISTS zyva_template_version_frozen();
DROP TYPE IF EXISTS "BusinessSize", "ModuleAvailability", "TemplateVersionStatus", "OrganisationModuleStatus",
  "OrganisationWorkflowKind", "OrganisationWorkflowStatus", "OnboardingStatus";

-- The self-check as it was in 20261219090000_platform_admin.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting')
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
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261231073024_business_templates';

COMMIT;
