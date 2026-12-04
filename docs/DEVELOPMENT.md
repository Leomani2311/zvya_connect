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
8. Open the URL printed by Next.js and use the demo credentials printed by the seed command.

When `NODE_ENV=development` and SES is not configured, local registration auto-verifies the account. With SES configured, it sends the normal email verification link. Production always requires email verification. Never use production customer data in a local workspace.

The local seed creates two accounts with password `ZyvaDemo!2026`: `admin@zyvaconnect.com` (Owner) and `demo@zyvaconnect.com` (Sales Manager, which cannot delete customers, add branches, or change settings). **Fill demo admin** and **Fill demo staff** buttons appear on the login screen when `NEXT_PUBLIC_DEMO_LOGIN_ENABLED=true`. The seed and login helper are development-only.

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
- `pnpm test` — tenant isolation and row-level security tests against `DATABASE_URL` (migrations must be applied). Each run creates its own test organisations and users (emails `rls-test+…@example.test`) and deletes them afterwards, so it is safe on a development database. The database role must not be a superuser.

## Tenant isolation and row-level security

Every tenant-owned table has a PostgreSQL row-level security policy (migration `20261204140000_row_level_security`), so a query that forgets its `organisationId` filter still cannot read or write another organisation's rows. The policies read three per-connection settings that `packages/database` applies when a connection is checked out:

- `app.organisation_id` — set by `TenantGuard` (and `ApiKeyGuard`, website lead capture) for the request's organisation.
- `app.user_id` — set by `SessionGuard`; lets a user list their own memberships and organisations across tenants.
- `app.rls_bypass` — only inside `runAsSystem(...)`, for work that is cross-tenant by nature: sign-up, API-key lookup, Meta webhooks, the demo seed, and audit entries written to all of a user's organisations.

With no context, tenant tables read as empty and reject writes, so a missing context fails closed. Code outside an HTTP request (scripts, future background jobs) must wrap its work in `runForTenant(organisationId, …)` or, deliberately, `runAsSystem(…)`. Identity tables (`User`, `Session`, tokens, MFA) are not tenant-owned and have no policies.

Rules for new code:

- A new table with an `organisationId` column needs `ENABLE`/`FORCE ROW LEVEL SECURITY` and a `tenant_isolation` policy in its migration. `pnpm test` fails until it has one.
- A data migration that must touch every tenant starts with `SET LOCAL app.rls_bypass = 'on';`.
- Superusers and roles with `BYPASSRLS` ignore all policies. The API logs a warning at startup with such a role and refuses to start in production. The Docker Compose `zyva` user is a superuser; to enforce RLS locally, connect as an ordinary role that owns the database (as `.github/workflows/ci.yml` does).
- Prisma Client internals are patched so that queries Prisma batches together keep the context of the request that made them (`keepRequestContextThroughBatching` in `packages/database/src/index.ts`). It checks the internals it relies on at startup; re-run `pnpm test` when upgrading Prisma.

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
- [ ] Invitations, the full role permission matrix, broader automated tests (beyond tenant isolation), and real-provider verification (needs your Meta/MSG91/SES/Anthropic accounts)

### Provider setup (Phase 4)

- **WhatsApp:** Settings → Messaging → WhatsApp: phone-number ID + permanent access token from your Meta Business app. Point the Meta webhook to `<API>/api/v1/webhooks/meta/whatsapp` and set `META_APP_SECRET` and `META_WEBHOOK_VERIFY_TOKEN`. Only Meta-approved templates can start conversations.
- **SMS:** MSG91 auth key + DLT-registered sender ID; each template needs its MSG91/DLT template ID.
- **Email:** an SES-verified from-address; the API server needs AWS credentials.
- **AI insights:** set `ANTHROPIC_API_KEY` on the API server. Uses `claude-opus-5-5` with server-side refusal fallbacks; only aggregated report numbers are sent.
- Messages are never faked: without credentials, a channel reports "not set up" and the attempt is logged as failed.

Phone numbers are matched by a canonical key that defaults to India (+91): `+91 98765 43210`, `098765 43210`, and `9876543210` are the same contact. Leads take their status from their stage: moving to a terminal stage converts or loses the lead, and setting a status moves the lead to a matching stage.

## Environment notes

`.env.example` contains names and local defaults only. Real credentials must remain in ignored `.env` files or a managed secret store. In deployed environments, inject variables and AWS credentials through workload identity/role rather than static keys. In development, the API permits localhost/127.0.0.1 origins on alternate ports (such as Next.js port 3001) for CORS and origin checks. Production permits only the configured `WEB_ORIGIN`.

## Current gaps before pilot use

This is the start of implementation, not a launch-ready product. Email verification and password recovery require SES; invitations, branch/team administration, a full role permission matrix, append-only audit coverage, import/export, date-filtered analytics, and provider integrations remain to be built. Customer and lead notes do not exist in this slice, which helps avoid collecting clinical details accidentally. Authentication throttling currently uses process-local storage and needs shared storage or an edge limit before running multiple API instances.
