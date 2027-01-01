# Database roles

Zyva Connect relies on PostgreSQL row-level security (RLS) to keep organisations apart. RLS only
holds if the API connects as a role that is held to the policies. This page defines the roles,
their privileges, and how to set them up. The setup script is
[`packages/database/sql/roles.sql`](../packages/database/sql/roles.sql).

## The roles

| Role | Used by | Connection | Owns tables | Superuser / BYPASSRLS | Can change audit and consent rows |
|---|---|---|---|---|---|
| `zyva_owner` (name configurable) | Migrations only (the ECS migrate task) | `DATABASE_URL` of the migrate task | Yes: schema and every table | No | Only by lifting the append-only trigger deliberately |
| `zyva_app` (name configurable) | API and worker, every request | `DATABASE_URL` | No | No | No (`UPDATE`, `DELETE`, `TRUNCATE` revoked) |
| `zyva_system` (fixed name) | Cross-tenant work in `runAsSystem(…)`: sign-up, API-key lookup, provider webhooks | `DATABASE_SYSTEM_URL` | No | No | No |
| RDS master user | Administration only: running `roles.sql`, emergencies | Never configured in the app | No | `rds_superuser` | — |

The runtime role `zyva_app` is **not** a member of `zyva_system`. That is the point of the
separation: nothing that runs on the API's main connection pool, including injected SQL, can switch
tenant isolation off. The owner role is a member of `zyva_system` so that data migrations can touch
every tenant (`SET LOCAL ROLE zyva_system;`). The owner already controls the tables, so this gives it
nothing new.

## How "system" work is recognised

The policies call `zyva_rls_bypass()`:

- **Role separation off** (no `zyva_role_separation()` function in the database: local development,
  CI): the session setting `app.rls_bypass = 'on'` passes the policies, as before. `runAsSystem`
  sets it on the connection it uses.
- **Role separation on** (`roles.sql` has created `zyva_role_separation()`, owned by the owner
  role): only connections whose `current_user` is `zyva_system` pass. The setting is ignored. The
  API sends `runAsSystem` work to a second pool that logs in with `DATABASE_SYSTEM_URL`.

The switch is per database, so turning it on for one database never changes another on the same
server. The runtime role cannot drop the marker function, because it does not own it, and creating it
only makes the check stricter.

## What the API checks at startup

`rowLevelSecurityProblems()` (packages/database) runs before the API starts listening:

- The runtime role is not a superuser and has no `BYPASSRLS`.
- Every table with an `organisationId` column, plus `Organisation` and `Membership`, has RLS enabled
  **and forced**, with at least one policy (SQL function `zyva_rls_report()`). The same check covers
  the business-template catalogue tables (readable by everyone, written only in the system
  context) and `OnboardingSession`. Its `user_owned` policy limits each row to the user in
  `app.user_id`.
- The append-only triggers on `AuditLog` and `ConsentRecord` exist and are enabled.
- The runtime role is not a member of `zyva_system`. With role separation on, `DATABASE_SYSTEM_URL`
  is set and logs in as `zyva_system`, which is not a superuser and has no `BYPASSRLS`.
- **Production only:** role separation is on, `DATABASE_SYSTEM_URL` is set, neither the runtime nor
  the system role owns any table, and neither can update, delete or truncate audit or consent rows.

In development each problem is logged as a warning. In production the API refuses to start and
lists every problem.

## Setting up a new database (RDS)

1. Create the database (Terraform). The RDS master password stays in Secrets Manager and is never
   given to the application.
2. As the master user, run the role script **before** the first migration:

   ```sh
   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v owner=zyva_owner -v app=zyva_app \
        -f packages/database/sql/roles.sql
   ```

   It is safe to run again. It creates the three roles without any special attributes, takes
   `zyva_system` away from the runtime role, hands the `public` schema to the owner, and stops
   anyone else creating objects in it. It grants the runtime and system roles `SELECT, INSERT,
   UPDATE, DELETE` on all tables, now and as default privileges for tables the owner creates later.
   It revokes `UPDATE, DELETE, TRUNCATE` on `AuditLog` and `ConsentRecord`, keeps
   `_prisma_migrations` for the owner only, and switches role separation on.
3. Set a password for each role from Secrets Manager. Passwords never appear in the script,
   Terraform state or the repository:

   ```sql
   ALTER ROLE zyva_owner PASSWORD '…';
   ALTER ROLE zyva_app PASSWORD '…';
   ALTER ROLE zyva_system PASSWORD '…';
   ```

4. Run the migrations as `zyva_owner` (migrate task), then start the API with
   `DATABASE_URL` → `zyva_app` and `DATABASE_SYSTEM_URL` → `zyva_system`.

A table that a later migration makes append-only also needs `REVOKE UPDATE, DELETE, TRUNCATE` for
both runtime roles; add it to `roles.sql` and re-run the script.

## Append-only audit and consent records

`AuditLog` and `ConsentRecord` are evidence. A trigger (`zyva_append_only`, migration
`20261207090000_rls_hardening`) rejects every `UPDATE`, `DELETE` and `TRUNCATE`, whoever is
connected, with one exception. Deleting a user account sets `AuditLog."actorUserId"` to `NULL`
through the foreign key, and nothing else may change in that update.

- To withdraw consent, insert a `WITHDRAWN` row. Never edit the `GRANTED` one.
- Customer merges no longer move consent rows. The merged customer gets `mergedIntoId` = the kept
  customer, and consent checks (campaign eligibility, the consent list, the customer profile)
  include consents of customers merged into the one being checked.
- Retention purges (see the retention policy, Phase 1C) and test or demo cleanup run as the table
  owner with `withAppendOnlyLifted(tx, …)`. That disables the trigger inside that one transaction
  only; the change is transactional, so no other session ever sees it off. With role separation on,
  the purge also needs `SET LOCAL ROLE zyva_system` to see the rows through the policies.

## Local development

The local `zyva` role owns the tables and runs the API, and role separation is off. This is fine
for development: the startup check passes, and strict mode lists exactly why it would refuse
production. `pnpm test` runs in this mode, as CI does. It also proves that role separation, once
on, stops the `app.rls_bypass` setting from working: it creates the marker function inside a
transaction that is rolled back.

To try full role separation locally, run `roles.sql` as `postgres` against a separate database and
point `DATABASE_URL` and `DATABASE_SYSTEM_URL` at it. Test cleanup then needs the owner role, so
run the test suite against a database without role separation.
