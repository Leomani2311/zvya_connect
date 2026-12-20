-- Database roles for Zyva Connect (see docs/DATABASE_ROLES.md). Safe to run again.
--
-- Run as an administrator (the RDS master user, or postgres locally), connected to the
-- application database, BEFORE the first migration on a new database:
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
--        -v owner=zyva_owner -v app=zyva_app -f packages/database/sql/roles.sql
--
-- Then set each password from Secrets Manager (never commit them), for example:
--   ALTER ROLE zyva_owner PASSWORD '...';  ALTER ROLE zyva_app PASSWORD '...';  ALTER ROLE zyva_system PASSWORD '...';
--
-- Roles:
--   :owner       owns the schema and every table; runs migrations only (DATABASE_URL of the migrate task).
--   :app         the API and worker at request time (DATABASE_URL). Not an owner, not a superuser,
--                no BYPASSRLS, not a member of zyva_system, cannot change audit or consent records.
--   zyva_system  cross-tenant work only (sign-up, API-key lookup, provider webhooks): DATABASE_SYSTEM_URL.
--                Passes the tenant policies by name once role separation is on; otherwise the same
--                privileges as :app.
--
-- Re-run after a migration that adds tables only if default privileges were not in place when
-- the tables were created (they are, once this script has run before the migrations).

\set ON_ERROR_STOP on

SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', :'owner')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner') \gexec
SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', :'app')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app') \gexec
SELECT 'CREATE ROLE zyva_system LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE'
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zyva_system') \gexec

-- Attributes, in case the roles existed already.
SELECT format('ALTER ROLE %I NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', r) FROM unnest(ARRAY[:'app', 'zyva_system']) AS r \gexec

-- The runtime role must never be able to become zyva_system (that would let any query lift the policies).
SELECT format('REVOKE zyva_system FROM %I', :'app')
  WHERE pg_has_role(:'app', 'zyva_system', 'MEMBER') \gexec

-- Data migrations that must touch every tenant run `SET LOCAL ROLE zyva_system` (with role separation
-- on, the app.rls_bypass setting no longer works). The owner can already change or drop the
-- policies on its own tables, so this gives it nothing new.
SELECT format('GRANT zyva_system TO %I', :'owner')
  WHERE NOT pg_has_role(:'owner', 'zyva_system', 'MEMBER') \gexec

-- On RDS the master user is not a superuser: it needs membership of the owner role to hand over the schema.
SELECT format('GRANT %I TO %I', :'owner', current_user)
  WHERE NOT pg_has_role(current_user, :'owner', 'MEMBER') \gexec

-- Schema: owned by the owner role; nobody else may create objects in it.
SELECT format('ALTER SCHEMA public OWNER TO %I', :'owner') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SELECT format('GRANT USAGE ON SCHEMA public TO %I, zyva_system', :'app') \gexec

-- Existing tables (if migrations ran before this script) and every table the owner creates later.
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I, zyva_system', :'app') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I, zyva_system', :'owner', :'app') \gexec

-- Migration bookkeeping is the owner's alone.
SELECT format('REVOKE ALL ON public."_prisma_migrations" FROM %I, zyva_system', :'app')
  WHERE to_regclass('public."_prisma_migrations"') IS NOT NULL \gexec

-- Audit and consent records are append-only (the trigger in 20261207090000_rls_hardening also enforces it).
SELECT format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM %I, zyva_system', t, :'app')
  FROM unnest(ARRAY['AuditLog', 'ConsentRecord', 'PlatformAuditLog', 'LoginEvent']) AS t
  WHERE to_regclass(format('public.%I', t)) IS NOT NULL \gexec

-- Turn role separation on for THIS database: from now on only zyva_system passes the tenant
-- policies, and the app.rls_bypass setting is ignored. Owned by the owner role, so the runtime
-- role cannot drop it. The API refuses to start in production without it.
SELECT format($f$CREATE OR REPLACE FUNCTION public.zyva_role_separation() RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true'$f$) \gexec
SELECT format('ALTER FUNCTION public.zyva_role_separation() OWNER TO %I', :'owner') \gexec

-- Report what is now in place.
SELECT r.rolname AS role, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls, r.rolcanlogin AS login,
       pg_has_role(r.rolname, 'zyva_system', 'MEMBER') AS can_become_system
FROM pg_roles r WHERE r.rolname IN (:'owner', :'app', 'zyva_system') ORDER BY 1;
