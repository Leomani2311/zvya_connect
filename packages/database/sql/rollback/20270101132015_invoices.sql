-- Rollback for migration 20270101132015_invoices.
--
-- Run by hand, as the owner role, only after deploying an API build from before the migration
-- (5e-2):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20270101132015_invoices.sql
--
-- Refused while any invoice exists: issued tax invoices must be kept. Drops billing details
-- customers entered: export them first if they matter.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Invoice") THEN
    RAISE EXCEPTION 'invoices have been issued: they must be kept';
  END IF;
END $$;

DROP TABLE IF EXISTS "Invoice", "InvoiceSequence", "BillingProfile";
DROP TYPE IF EXISTS "InvoiceTaxSplit";

-- The self-check as it was in 20270101115717_payments.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting',
                           'Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion', 'OnboardingSession',
                           'PlatformAdminScope', 'PlatformAdminInvitation', 'OrganisationStatusChange', 'OrganisationNote', 'OrganisationLimitOverride',
                           'CatalogueItem', 'CatalogueVersion', 'CataloguePrice', 'CatalogueDiscount',
                           'Subscription', 'SubscriptionItem', 'SubscriptionChange', 'PaymentOrder', 'PaymentEvent')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange'), ('SubscriptionChange'), ('PaymentEvent')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270101132015_invoices';

COMMIT;
