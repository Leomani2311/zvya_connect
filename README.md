# Zyva Connect

Zyva Connect is a healthcare marketing CRM for Indian clinics and healthcare organisations. It
handles customers, leads, appointments, follow-ups, consent and patient messaging. It is not a
clinical records or hospital management system.

## Documentation

- [PRD](docs/PRD.md) · [Architecture](docs/ARCHITECTURE.md) · [Database model](docs/DATABASE.md)
- [Prisma schema](packages/database/prisma/schema.prisma) · [OpenAPI contract](docs/openapi.yaml) (generated; checked by tests)
- [Security](docs/SECURITY.md) · [Database roles](docs/DATABASE_ROLES.md) · [Encryption keys and sign-in protection](docs/SECURITY_KEYS.md) · [Data retention](docs/DATA_RETENTION.md) · [Web app on S3 + CloudFront](docs/DEPLOY_WEB.md) · [API container](docs/CONTAINER.md) · [Background worker](docs/WORKER.md)
- [Template-first onboarding](docs/ONBOARDING.md)
- [UI inventory](docs/UI_UX.md) · [AWS plan](docs/AWS.md) · [Roadmap and risks](docs/ROADMAP.md) · [Local development](docs/DEVELOPMENT.md)

## What is built

- **Stack:** TypeScript monorepo. Next.js 16 web app, NestJS 12 REST API, Prisma 7 with PostgreSQL 16.
- **Accounts:**
  - Registration with email verification.
  - Password reset.
  - Optional two-step verification (TOTP plus recovery codes).
  - Account lockout.
  - Signed-in sessions that users can review and revoke.
- **Organisations:**
  - Branches.
  - Team invitations.
  - Built-in and custom roles.
  - Team categories and shifts.
- **CRM:**
  - Customers with custom fields, tags and consent history.
  - Leads across configurable pipelines and stages, with lead sources.
  - Quick capture.
  - Appointments with availability.
  - Follow-up tasks.
  - Automation rules (for example round-robin assignment).
  - Duplicate detection and merging.
  - CSV import and export.
- **Messaging:**
  - WhatsApp (Meta Cloud API), SMS (MSG91) and email (SES) channels.
  - Templates.
  - Campaigns that check consent per channel and purpose.
  - Opt-out by STOP reply.
- **Reports:**
  - Sources and spend.
  - Funnel.
  - Team performance and response time.
  - Appointments and follow-ups.
  - Lead scores.
  - AI insights built from aggregates only, with a daily quota per organisation.
- **Integrations:**
  - A public website enquiry form, with privacy notice and optional consent.
  - A scoped public API with API keys.
  - Signed outbound webhooks.
- **Business templates (in progress, see [docs/ONBOARDING.md](docs/ONBOARDING.md)):**
  - An industry catalogue of 10 industries and 51 business categories.
  - Five business sizes and 15 modules. Payments, Customer Support and AI Agents are marked
    "coming soon".
  - A fully configured Clinic template, plus a default template for every other category.
  - An onboarding API with autosave and transactional, idempotent organisation creation.
  - Modules that switch features on and off on the server, and workflow presets that start only
    once approved.
  - A mobile-first onboarding wizard (sign up, then set up), a Modules page, and navigation and
    dashboard that follow the enabled modules.
  - Template administration in the admin console: business types, sizes, modules, and
    template versions you can draft, preview and publish.
- **Security:** see [docs/SECURITY.md](docs/SECURITY.md).
  - PostgreSQL row-level security on every tenant table, plus role separation for production.
  - Append-only audit and consent records.
  - Encrypted secrets with key rotation.
  - Rate limits on every route.
- **Not built yet:**
  - Billing.
  - The retention purge job.
  - Support access.
  - Production deployment (AWS). The web app is ready as a static export (docs/DEPLOY_WEB.md); the
    API container (docs/CONTAINER.md) and background worker (docs/WORKER.md) are ready; AWS
    resources and pipelines are Phases 5–6.

## Demo login

Run `pnpm demo:seed` after migrations. It creates the local demo workspace and two workspace
accounts, both with password `ZyvaDemo!2026`:
- `admin@zyvaconnect.com` (Owner)
- `demo@zyvaconnect.com` (Sales Manager)
It also creates `superadmin@zyvacare.com` (platform Super Admin), with the same password. The
superadmin demo can sign in at `/platform-login` and must set up two-step verification.

`pnpm demo:seed:bulk` adds 1,000 customers, leads and appointments. The seeds and the visible
login helper are for local development only and must never be enabled in production.

## Start locally

See [Local development](docs/DEVELOPMENT.md). Tests: `pnpm test` (needs a migrated database).
