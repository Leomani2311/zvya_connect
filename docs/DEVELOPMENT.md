# Local Development

## Prerequisites

- Node.js 22.12 or newer (tested environment target: 22.20)
- pnpm 9.1.0 via Corepack
- Docker Desktop / Docker Engine for PostgreSQL 17
- AWS SES is optional for local sign-in and registration; configure it only to exercise real email delivery

## First run

1. Copy `.env.example` to `.env`, then set `DATABASE_URL`, `WEB_ORIGIN`, and `NEXT_PUBLIC_API_URL`. `EMAIL_FROM` and AWS credentials are optional for local development.
2. Start PostgreSQL: `docker compose up -d postgres`.
3. Install pinned workspace dependencies: `pnpm install`.
4. Generate Prisma client: `pnpm db:generate`.
5. Create/apply the initial development migration: `pnpm db:migrate`.
6. Create the local demo account and sample workspace: `pnpm demo:seed`.
7. Start web and API: `pnpm dev`.
8. In a second terminal, start the background worker: `pnpm dev:worker`. It sends messages,
   campaigns, webhooks and emails (docs/WORKER.md); without it they stay queued.
9. Open the URL printed by Next.js and use the demo credentials printed by the seed command.

When `NODE_ENV=development` and SES is not configured, local registration auto-verifies the account. With SES configured, it sends the normal email verification link. Production always requires email verification. Never use production customer data in a local workspace.

The local seed creates two workspace accounts with password `ZyvaDemo!2026`: `admin@zyvaconnect.com` (Owner) and `demo@zyvaconnect.com` (Sales Manager, which cannot delete customers, add branches, or change settings). It also creates `superadmin@zyvacare.com` with the same password. Set `DEMO_LOGIN_ENABLED=true` for the seed and `NEXT_PUBLIC_DEMO_LOGIN_ENABLED=true` for the web app to show the demo fill buttons and **Superadmin demo sign in** link. The superadmin sign-in is at `/platform-login` and requires setting up two-step verification. The seed and login helpers are development-only; never enable them in production.

### PostgreSQL shadow database permission

`prisma migrate dev` needs a shadow database. If the `zyva` role cannot create databases, ask a PostgreSQL administrator to create a dedicated disposable database owned by that role:

```sql
CREATE DATABASE zyva_connect_shadow OWNER zyva;
```

Set `SHADOW_DATABASE_URL` in `.env` to the same server and credentials as `DATABASE_URL`, but with database name `zyva_connect_shadow`. Keep the two database names different: Prisma resets the configured shadow database during development migrations. The application role does not need the global `CREATEDB` privilege when this dedicated database is configured. Prisma documents this manual setup [for restricted database users](https://www.prisma.io/docs/orm/v7/prisma-migrate/understanding-prisma-migrate/shadow-database).

## Workspace commands

- `pnpm dev` — generate Prisma Client, build the database workspace, then start Next.js and the compiled NestJS API. Restart the API process after API code changes.
- `pnpm db:generate` — generate the typed Prisma client
- `pnpm db:migrate` — create/apply local development migrations
- `pnpm build` — build each workspace package
- `pnpm typecheck` — TypeScript checks across packages
- `pnpm demo:seed` — create or reset the "Zyva Demo Clinic" with its two demo sign-ins (development only)
- `pnpm demo:seed:bulk` — fill the demo clinic with realistic volume: 4 branches, 6 team categories, 2 custom roles, 5 shifts, 29 staff (password `ZyvaDemo!2026`, emails `…@staff.zyva.test`), 1,000 customers, 1,000 leads with stage history, 1,000 appointments inside staff shifts, ~800 follow-ups, tags, consents and 6 months of marketing spend. Seeded rows have ids starting with `5eed`; re-running replaces them (and anything attached to seeded customers or leads) and leaves everything else alone. Run `pnpm demo:seed` first.
- `pnpm test` — tenant isolation and row-level security tests against `DATABASE_URL` (migrations must be applied). Each run creates its own test organisations and users (emails `rls-test+…@example.test`) and deletes them afterwards, so it is safe on a development database. The database role must not be a superuser.

## Tenant isolation and row-level security

Every tenant-owned table has a PostgreSQL row-level security policy (migration `20261204140000_row_level_security`), so a query that forgets its `organisationId` filter still cannot read or write another organisation's rows. The policies read three per-connection settings that `packages/database` applies when a connection is checked out:

- `app.organisation_id` — set by `TenantGuard` (and `ApiKeyGuard`, website lead capture) for the request's organisation.
- `app.user_id` — set by `SessionGuard`; lets a user list their own memberships and organisations across tenants.
- `app.rls_bypass` — only inside `runAsSystem(...)`, for work that is cross-tenant by nature: sign-up, API-key lookup, Meta webhooks, the demo seed, and audit entries written to all of a user's organisations. In production this setting is ignored: with role separation on (`packages/database/sql/roles.sql`), `runAsSystem` work runs on a second connection pool that logs in as `zyva_system` (`DATABASE_SYSTEM_URL`), the only role the policies let through. See [DATABASE_ROLES.md](DATABASE_ROLES.md).

With no context, tenant tables read as empty and reject writes, so a missing context fails closed. Code outside an HTTP request (scripts, future background jobs) must wrap its work in `runForTenant(organisationId, …)` or, deliberately, `runAsSystem(…)`. Identity tables (`User`, `Session`, tokens, MFA) are not tenant-owned and have no policies.

Rules for new code:

- A new table with an `organisationId` column needs `ENABLE`/`FORCE ROW LEVEL SECURITY` and a `tenant_isolation` policy in its migration. `pnpm test` fails until it has one.
- A data migration that must touch every tenant starts with `SET LOCAL app.rls_bypass = 'on';` and, for databases with role separation on, `SET LOCAL ROLE zyva_system;` (the owner role is a member).
- `AuditLog` and `ConsentRecord` are append-only (trigger `zyva_append_only`): record a new row (for example a `WITHDRAWN` consent) instead of changing one. Customer merges link the merged customer (`Customer.mergedIntoId`) instead of moving consent rows; consent checks follow that link. Only the table owner can lift the rule, inside one transaction, with `withAppendOnlyLifted(tx, …)` (retention purges, test and demo-data cleanup).
- Superusers and roles with `BYPASSRLS` ignore all policies. At startup the API checks every tenant table (`rowLevelSecurityProblems()`, backed by the `zyva_rls_report()` SQL function), logs each problem as a warning in development, and refuses to start in production, where it also requires role separation, a runtime role that owns no tables and cannot change audit or consent records. The Docker Compose `zyva` user is a superuser; to enforce RLS locally, connect as an ordinary role that owns the database (as `.github/workflows/ci.yml` does).
- Prisma Client internals are patched so that queries Prisma batches together keep the context of the request that made them (`keepRequestContextThroughBatching` in `packages/database/src/index.ts`). It checks the internals it relies on at startup; re-run `pnpm test` when upgrading Prisma.

## Roles, permissions and team management

Access is checked by permission, not by role name. `apps/api/src/modules/core/permissions.ts` lists every permission and maps each built-in role (Owner, Admin, Marketing manager, Sales manager, Support executive, Analyst) to a fixed set; organisations can add custom roles (`Role` table, membership role `CUSTOM`) with any combination. `TenantGuard` works out the member's permissions on every request, so a role change applies immediately.

- A route declares what it needs with `@RequirePermission("…")`, or `@RequirePermission("owner")` for owner-only actions (managing custom roles).
- Routes without it: any active member may read (GET); any other method needs `records.write`.
- Nobody can give a role with permissions they do not hold themselves, only owners can create or change owners, members cannot change their own access, and the organisation always keeps an active owner.
- New members are invited (`POST /organisations/:id/team/members`) and join through `/accept-invite?token=…`; the link lasts 7 days. Without `EMAIL_FROM` in development the API returns the link instead of emailing it, and the Team page shows it to copy.
- Team categories group members (one each); shifts are recurring working hours (`HH:MM`, days 0 = Sunday) that members are assigned to.
- Leads can belong to a team (`Lead.teamCategoryId`). Automation can put a lead in a team (`SET_TEAM_CATEGORY`) and round-robin through a team's active members instead of fixed people (`ASSIGN_ROUND_ROBIN` with `teamCategoryId`), optionally only people on shift (`onShiftOnly`; if nobody is on shift, everyone in the pool is used). A category used by a rule cannot be deleted.
- Shift checks live in `core/schedule.service.ts`. Times are read in the shift's branch timezone, else the booking's branch, else the organisation's; a shift ending before it starts runs past midnight. Booking an appointment outside the assignee's shifts returns 409 `APPOINTMENT_OFF_SHIFT` unless `allowOffShift: true`; people with no shifts are never checked. `GET /appointments/availability?startsAt=…&durationMinutes=…` lists each member's shift status (`on`/`off`/`none`) and whether they are already booked.

## Implementation progress

- [x] Monorepo and local PostgreSQL scaffold
- [x] Registration, password hashing/recovery, email verification, session login/logout, and auth throttles
- [x] Active membership guard for tenant-scoped APIs; analyst requests are read-only
- [x] Customer create/search/detail/update/soft-delete API, append-only consent events, and initial customer UI
- [x] Lead create/list/stage update API and initial pipeline UI
- [x] Follow-up create/list/update API and initial completion UI
- [x] Live dashboard counts and recent customer/task panels
- [x] Branch, team (read-only), settings, reports, and website lead-capture screens
- [x] Owner/admin-only routes via `@RequireRoles` (branch creation, customer deletion, organisation settings)
- [x] CI: fresh-database migration replay, schema drift check, typecheck, and build
- [x] Audit log of every change; CSV import (preview + dedupe) and export; duplicate review and merge; two-step verification (TOTP + recovery codes)
- [x] Multiple pipelines, stage editor, custom fields, lead sources, quick enquiries, Kanban board, appointments with reminders and no-show tracking
- [x] Automation rules (round-robin, follow-up tasks, priority) and reports (funnel, trend, source cost, team, response time, show-up rate)
- [x] Messaging (WhatsApp Cloud API, MSG91 SMS, SES email) with a consent gate, templates, campaigns, STOP opt-out webhook; signed outgoing webhooks; API keys + open API; lead scores; AI insights (Claude, aggregates only)
- [x] PostgreSQL row-level security on every tenant-owned table; tenant isolation tests (database-level and API-level) in CI
- [x] Invitations and invitation acceptance; built-in and custom role permissions with privilege limits
- [x] Automated coverage beyond tenant isolation (auth, team permissions, jobs, integrations, platform, OpenAPI, and web origin)
- [x] Template-first onboarding: business catalogue and templates, onboarding wizard with autosave, transactional provisioning, module-driven features, template administration ([ONBOARDING.md](ONBOARDING.md))
- [ ] Verify real-provider delivery and callbacks with configured Meta, MSG91, SES, and Anthropic accounts

### Provider setup (Phase 4)

- **WhatsApp:** Settings → Messaging → WhatsApp: phone-number ID + permanent access token from your Meta Business app. Point the Meta webhook to `<API>/api/v1/webhooks/meta/whatsapp` and set `META_APP_SECRET` and `META_WEBHOOK_VERIFY_TOKEN`. Only Meta-approved templates can start conversations.
- **SMS:** MSG91 auth key + DLT-registered sender ID; each template needs its MSG91/DLT template ID.
- **Email:** an SES-verified from-address; the API server needs AWS credentials.
- **AI insights:** set `ANTHROPIC_API_KEY` on the API server. Uses `claude-opus-5-5` with server-side refusal fallbacks; only aggregated report numbers are sent.
- Messages are never faked: without credentials, a channel reports "not set up" and the attempt is logged as failed.

Phone numbers are matched by a canonical key that defaults to India (+91): `+91 98765 43210`, `098765 43210`, and `9876543210` are the same contact. Leads take their status from their stage: moving to a terminal stage converts or loses the lead, and setting a status moves the lead to a matching stage.

## Business templates in development

- **Account first:** with `EMAIL_FROM` unset in development, sign-up skips email verification.
  With it set, open the verification link from the email, or the API log, before signing in.
  Signing in with no organisation opens `/onboarding`.
- **Restart after API changes:** `pnpm dev` builds the API once and runs it. It doesn't reload on
  changes, so restart `pnpm dev` after changing API code.
- **The initial catalogue:** industries, sizes, modules and the clinic and default templates live
  in `packages/database/catalog/initial-catalog.json`. The migration's INSERT statements are
  generated from it by `node packages/database/scripts/catalog-sql.mjs`.
  - Change that file only together with a new migration. Never edit an applied migration.
  - After deployment, change the catalogue in the admin console (Business templates).
- **Admin console:** needs an admin on `SUPER_ADMIN_EMAIL_DOMAIN` with two-step verification. See
  `pnpm superadmin`.
- **Tests:**
  - `apps/api/test/onboarding.test.ts` covers the template engine, onboarding and provisioning,
    and module gating.
  - `apps/api/test/platform-templates.test.ts` covers template administration. Its cleanup lifts
    the frozen-version trigger inside its own transaction, which the test database owner may do.

## Environment notes

`.env.example` contains names and local defaults only. Real credentials must remain in ignored `.env` files or a managed secret store. In deployed environments, inject variables and AWS credentials through workload identity/role rather than static keys. In development, the API permits localhost/127.0.0.1 origins on alternate ports (such as Next.js port 3001) for CORS and origin checks. Production permits only the configured `WEB_ORIGIN`.

## Current gaps before pilot use

This is the start of implementation, not a launch-ready product. Email verification, password recovery, and invitations require SES in deployed environments. Real-provider delivery and callbacks still need verification using the organisation's Meta, MSG91, SES, and Anthropic accounts. Billing, the automated personal-data retention purge, support access, and production deployment remain open; see [ROADMAP.md](ROADMAP.md), [DATA_RETENTION.md](DATA_RETENTION.md), and [TERRAFORM.md](TERRAFORM.md). Customer and lead notes do not exist, which helps avoid collecting clinical details accidentally.
