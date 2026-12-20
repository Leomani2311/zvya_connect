-- Row-level security hardening.
--
-- 1. Cross-tenant ("system") work can be tied to a database role instead of a session setting.
--    By default (local development, CI) the app.rls_bypass setting still switches the policies off,
--    as before. Once an administrator has turned on role separation for this database (the marker
--    function zyva_role_separation(), created by packages/database/sql/roles.sql; see
--    docs/DATABASE_ROLES.md), only connections running as the zyva_system role pass, and the setting
--    is ignored. The runtime role is not a member of zyva_system, so nothing it runs, including
--    injected SQL calling set_config(), can switch tenant isolation off. The marker belongs to the
--    schema owner, so the runtime role cannot remove it, and creating it only ever makes this stricter.
-- 2. AuditLog and ConsentRecord become append-only: rows can be inserted and read, never changed or
--    removed, whoever is connected. Only the table owner can lift this, deliberately, by disabling
--    the trigger inside a transaction (retention purges, test cleanup).
-- 3. Customer merges link the merged customer to the kept one (mergedIntoId) instead of moving
--    rows, so consent evidence keeps the customer it was given by.

CREATE OR REPLACE FUNCTION zyva_rls_bypass() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$
    SELECT CASE
      WHEN to_regprocedure('zyva_role_separation()') IS NOT NULL THEN current_user = 'zyva_system'
      ELSE coalesce(current_setting('app.rls_bypass', true), '') = 'on'
    END
  $$;

-- ---------- Append-only audit and consent evidence ----------
CREATE OR REPLACE FUNCTION zyva_append_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    -- Deleting a user account sets AuditLog."actorUserId" to NULL (ON DELETE SET NULL). That is the
    -- only change allowed: the record of what happened stays, without the deleted person's id.
    -- (Nested IFs: PL/pgSQL does not short-circuit AND, and ConsentRecord has no actorUserId column.)
    IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'AuditLog' THEN
      IF NEW."actorUserId" IS NULL AND OLD."actorUserId" IS NOT NULL
         AND (to_jsonb(NEW) - 'actorUserId') = (to_jsonb(OLD) - 'actorUserId') THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION '% rows are append-only: % is not allowed', TG_TABLE_NAME, TG_OP
      USING ERRCODE = 'insufficient_privilege', HINT = 'Audit and consent records are evidence. Record a new row (for example a WITHDRAWN consent) instead.';
  END
  $$;

CREATE TRIGGER zyva_append_only BEFORE UPDATE OR DELETE ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only_truncate BEFORE TRUNCATE ON "AuditLog" FOR EACH STATEMENT EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only BEFORE UPDATE OR DELETE ON "ConsentRecord" FOR EACH ROW EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only_truncate BEFORE TRUNCATE ON "ConsentRecord" FOR EACH STATEMENT EXECUTE FUNCTION zyva_append_only();

-- ---------- Customer merges link instead of moving consent rows ----------
ALTER TABLE "Customer" ADD COLUMN "mergedIntoId" UUID;
CREATE INDEX "Customer_organisationId_mergedIntoId_idx" ON "Customer"("organisationId", "mergedIntoId");

-- ---------- Self-check used at API startup and by the tests ----------
-- One row per problem; no rows means every tenant table is protected. Reads only the catalogue.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership') OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
