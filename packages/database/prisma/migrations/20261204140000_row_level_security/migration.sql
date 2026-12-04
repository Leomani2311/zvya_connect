-- Row-level security: tenant-owned rows are visible and writable only within their organisation.
--
-- The API sets these per connection (packages/database/src/index.ts):
--   app.organisation_id  the organisation of the current request
--   app.user_id          the signed-in user (to list their own memberships across organisations)
--   app.rls_bypass       'on' only for deliberate cross-tenant work (sign-up, API-key lookup, webhooks, seeding)
-- With nothing set, tenant tables read as empty and reject writes.
--
-- FORCE applies the policies to the table owner too, so the API is held to them even when it
-- connects as the role that owns the schema. Superusers and BYPASSRLS roles are never held to
-- policies: the API refuses to start in production with such a role.
--
-- Data migrations that must touch every tenant should start with: SET LOCAL app.rls_bypass = 'on';
-- Identity tables (User, Session, tokens, MFA) are not tenant-owned and have no policies.

CREATE OR REPLACE FUNCTION zyva_rls_bypass() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT coalesce(current_setting('app.rls_bypass', true), '') = 'on' $$;

CREATE OR REPLACE FUNCTION zyva_current_organisation() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.organisation_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION zyva_current_user() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- Tables with an "organisationId" column: one policy for reads and writes.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'Branch', 'Customer', 'Tag', 'CustomerTag', 'ConsentRecord', 'Pipeline', 'LeadStage', 'LeadSource',
    'CustomFieldDefinition', 'Appointment', 'Lead', 'LeadEvent', 'FollowUpTask', 'AuditLog',
    'IntegrationEvent', 'AutomationRule', 'SourceSpend', 'ChannelConfig', 'MessageTemplate', 'Message',
    'Campaign', 'WebhookEndpoint', 'ApiKey'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation())',
      t
    );
  END LOOP;
END $$;

-- Memberships: a user also sees their own memberships in other organisations (organisation picker),
-- but writes are limited to the current organisation.
ALTER TABLE "Membership" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Membership" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Membership"
  USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation() OR "userId" = zyva_current_user())
  WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());

-- Organisations: the current one, plus those the signed-in user belongs to (read only).
ALTER TABLE "Organisation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Organisation" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Organisation"
  USING (
    zyva_rls_bypass()
    OR "id" = zyva_current_organisation()
    OR EXISTS (SELECT 1 FROM "Membership" m WHERE m."organisationId" = "Organisation"."id" AND m."userId" = zyva_current_user())
  )
  WITH CHECK (zyva_rls_bypass() OR "id" = zyva_current_organisation());
