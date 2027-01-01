-- Rollback for migration 20270101115717_payments.
--
-- Run by hand, as the owner role, only after deploying an API build from before the migration:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20270101115717_payments.sql
--
-- Refused while any subscription paid online exists: those are records of money received. Move
-- them first (or keep this migration). Drops every payment order and webhook record: export them
-- before, if any were real.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Subscription" WHERE "source"::text = 'ONLINE') THEN
    RAISE EXCEPTION 'subscriptions paid online exist: rolling back would lose them';
  END IF;
END $$;

DROP TABLE IF EXISTS "PaymentEvent", "PaymentOrder";
DROP FUNCTION IF EXISTS zyva_payment_order_rules();
DROP TYPE IF EXISTS "PaymentOrderPurpose", "PaymentOrderStatus", "PaymentMode";

ALTER TABLE "Subscription" DROP CONSTRAINT "Subscription_interval";
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_interval" CHECK (("source" = 'MANUAL') = ("interval" IS NOT NULL));
-- Postgres cannot drop an enum value: rebuild the type without ONLINE.
ALTER TYPE "SubscriptionSource" RENAME TO "SubscriptionSource_old";
CREATE TYPE "SubscriptionSource" AS ENUM ('TRIAL', 'COMPLIMENTARY', 'MANUAL');
ALTER TABLE "Subscription" DROP CONSTRAINT "Subscription_interval", DROP CONSTRAINT "Subscription_trial";
ALTER TABLE "Subscription" ALTER COLUMN "source" TYPE "SubscriptionSource" USING ("source"::text::"SubscriptionSource");
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_interval" CHECK (("source" = 'MANUAL') = ("interval" IS NOT NULL));
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_trial" CHECK (("source" = 'TRIAL') = ("trialEndsAt" IS NOT NULL));
DROP TYPE "SubscriptionSource_old";

-- The self-check as it was in 20270101090529_subscriptions.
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
                           'Subscription', 'SubscriptionItem', 'SubscriptionChange')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange'), ('SubscriptionChange')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270101115717_payments';

COMMIT;
