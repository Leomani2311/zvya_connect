<p align="center">
  <img src="apps/web/src/app/icon.svg" width="64" height="64" alt="Zyva Connect logo">
</p>

<h1 align="center">Zyva Connect</h1>

<p align="center">
  The CRM and growth platform for businesses that run on enquiries, appointments and follow-ups.<br>
  Multi-tenant, multi-branch and built for India: WhatsApp, DLT SMS, GST invoices and Cashfree.
</p>

---

Zyva Connect brings together a business's leads, customers, appointments, follow-ups and customer messaging, with consent recorded for every message. It works for any industry: clinics, salons, coaching centres, agencies, retailers and more. Each organisation starts from a business template for its industry and switches modules on as it grows.

> Zyva Connect is a customer relationship tool. It is not a clinical records, hospital management or accounting system.

## Contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Tests](#tests)
- [Configuration](#configuration)
- [Security and tenant isolation](#security-and-tenant-isolation)
- [Documentation](#documentation)
- [Not built yet](#not-built-yet)
- [Working on this repository](#working-on-this-repository)

## Features

### Customers and leads
- Customers with company, custom fields, tags, consent history, duplicate detection and merging.
- Leads on configurable pipelines and stages, with lead sources, lead scores and a drag-and-drop board.
- Quick enquiry capture, CSV import and export, and a public website enquiry form with a privacy notice and optional consent.
- Appointments with availability and automatic reminder and rebooking follow-ups.
- Follow-up tasks and automation rules, such as round-robin assignment.

### Messaging
- One channel hub for **WhatsApp** (Meta Cloud API), **email** (Amazon SES) and **SMS** (MSG91, DLT), each connected with the organisation's own provider account. Keys are stored encrypted.
- **Template editor:**
  - channels: WhatsApp, email, SMS, LinkedIn and call scripts;
  - stages: introduction, icebreaker, follow-up and closing;
  - variables such as `{{customer_name}}`, `{{company_name}}`, `{{appointment_date}}` and `{{product_name}}`;
  - email formatting, a live preview for a real customer, and draft and published versions.
- LinkedIn messages and call scripts are filled in for each customer and copied by a person. LinkedIn does not allow automated messaging.
- Campaigns that check consent per channel and purpose, and opt-out by STOP reply.
- Facebook and Instagram lead ads arrive through Zapier or Make, using the public API.

### Company knowledge and AI
- Company knowledge: company details, products, customer stories and results, in draft and published versions.
- AI template drafts with Claude. Only the organisation's published knowledge is sent, never customer data.
- AI report insights built from aggregates only, with a daily quota per organisation.

### Reports
- Lead sources and spend, funnel, team performance and response time, appointments, follow-ups and lead scores.

### Organisations and teams
- Template-first onboarding:
  - an industry catalogue and business sizes;
  - modules switched on and off on the server;
  - workflow presets that only start once approved.
- Branches, team invitations, built-in and custom roles, team categories and shifts.
- Company logo upload. Without a logo, a colour monogram is shown.

### Accounts
- Registration with email verification, and password reset.
- Optional two-step verification (TOTP plus recovery codes).
- Account lockout, and sessions that users can review and revoke.

### Plans and billing
- Subscriptions with trials, entitlements resolved from the subscription, and per-organisation limit overrides.
- Online payment with Cashfree, recorded payments, plan changes and renewal reminders.
- GST invoices, refunds and credit notes.

### Integrations
- A scoped public API with API keys.
- Signed outbound webhooks with retries.

### Admin console
- Organisation management with status history, notes, support owner and bulk actions.
- The admin team with organisation scope and temporary access.
- Business template administration: draft, preview and publish template versions.
- Entitlements, platform audit log and health.

## Tech stack

| Part | Technology |
| --- | --- |
| Web app | Next.js 16 (static export), React 19, Inter, lucide icons |
| API | NestJS 12, zod 4, helmet, rate limits on every route |
| Database | PostgreSQL 17, Prisma 7, row-level security on every tenant table |
| Background work | Worker process with an in-memory queue locally and Amazon SQS in production |
| Messaging | Meta WhatsApp Cloud API, Amazon SES, MSG91 |
| Payments | Cashfree |
| AI | Claude (`claude-opus-5-5`) through the Anthropic SDK |
| Hosting (planned) | AWS: S3 and CloudFront for the web app; containers for the API and worker; Terraform in `infra/` |

## Repository layout

```
apps/
  api/         NestJS REST API, background worker, and the API test suite (apps/api/test)
  web/         Next.js web app: workspace, onboarding, admin console, public enquiry form
packages/
  database/    Prisma schema, migrations, manual rollback scripts (sql/rollback)
docs/          Product, architecture, security, feature and operations documents
infra/         Terraform and CloudFront configuration
scripts/       Repository scripts, e.g. the OpenAPI generator
```

## Getting started

You need **Node.js 22.12+**, **pnpm 9.1** (through Corepack) and **Docker** (for PostgreSQL).

```bash
cp .env.example .env          # set DATABASE_URL, WEB_ORIGIN and NEXT_PUBLIC_API_URL
docker compose up -d postgres
pnpm install
pnpm db:migrate               # apply migrations
pnpm demo:seed                # demo workspace and accounts
pnpm dev                      # web on http://localhost:3000, API on http://localhost:4000
pnpm dev:worker               # second terminal: sends messages, campaigns, webhooks and emails
```

Without the worker, messages stay queued. The full guide, including the shadow database that `prisma migrate dev` needs, is in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

### Demo accounts (local only)

`pnpm demo:seed` creates these accounts, all with the password `ZyvaDemo!2026`:

| Account | Role |
| --- | --- |
| `admin@zyvaconnect.com` | Owner of the demo workspace |
| `demo@zyvaconnect.com` | Sales Manager: can't delete customers, add branches or change settings |
| `superadmin@zyvacare.com` | Platform Super Admin, signs in at `/platform-login`; two-step verification required |

`pnpm demo:seed:bulk` adds about 1,000 customers, leads and appointments.

The seeds and the demo sign-in buttons (`DEMO_LOGIN_ENABLED`, `NEXT_PUBLIC_DEMO_LOGIN_ENABLED`) are for local development only. Never enable them in production.

## Tests

```bash
pnpm test        # API and web tests; needs a migrated database
```

The API tests run against a real PostgreSQL database. They cover:
- tenant and branch isolation, including a check that every tenant table is covered by row-level security;
- permissions, entitlements and limits, with allowed and denied cases;
- every feature's API contract;
- that `docs/openapi.yaml` matches the routes. Regenerate it with `node scripts/generate-openapi.cjs`.

## Configuration

Every setting is listed with comments in [`.env.example`](.env.example). The main ones:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL`, `SHADOW_DATABASE_URL` | PostgreSQL connections. Production also sets `DATABASE_SYSTEM_URL` for cross-tenant work ([roles](docs/DATABASE_ROLES.md)) |
| `WEB_ORIGIN`, `NEXT_PUBLIC_API_URL` | Where the web app and API live |
| `SESSION_SECRET`, `ENCRYPTION_KEY` | Session signing and encryption of MFA secrets, webhook secrets and channel keys ([key rotation](docs/SECURITY_KEYS.md)) |
| `AWS_REGION`, `EMAIL_FROM` | Amazon SES for account and customer email |
| `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN` | WhatsApp delivery statuses and STOP opt-outs |
| `CASHFREE_*` | Online payments (test and live keys) |
| `ANTHROPIC_API_KEY` | AI drafts and insights; leave empty to keep AI off |
| `QUEUE_DRIVER`, `JOBS_QUEUE_URL` | Background jobs: `memory` locally, `sqs` in production |

Never commit real keys. In production they come from AWS Secrets Manager.

## Security and tenant isolation

- **Row-level security** in PostgreSQL on every tenant table. Production also separates the roles for normal and cross-tenant database work.
- **Three separate checks, all enforced on the server:**
  - what the organisation's subscription allows (entitlements);
  - what the user may do (permissions);
  - whether the record belongs to the active organisation (resource scope).
- **Append-only records:** audit and consent records can't be changed.
- **Encrypted secrets** with key rotation.
- **Stable, machine-readable error codes.**
- **Uploads are checked and cleaned:** logos are checked by their content and stripped of metadata.

Details are in [docs/SECURITY.md](docs/SECURITY.md).

## Documentation

| Area | Documents |
| --- | --- |
| Product | [PRD](docs/PRD.md) · [Roadmap and risks](docs/ROADMAP.md) · [UI inventory](docs/UI_UX.md) |
| Architecture | [Architecture](docs/ARCHITECTURE.md) · [Database model](docs/DATABASE.md) · [Prisma schema](packages/database/prisma/schema.prisma) · [OpenAPI contract](docs/openapi.yaml) |
| Features | [Onboarding and business templates](docs/ONBOARDING.md) · [Company knowledge](docs/COMPANY_KNOWLEDGE.md) · [Message templates](docs/TEMPLATES.md) · [Organisation logo](docs/ORGANISATION_LOGO.md) · [Admin billing](docs/SUPER_ADMIN_BILLING.md) |
| Security | [Security](docs/SECURITY.md) · [Database roles](docs/DATABASE_ROLES.md) · [Keys and sign-in protection](docs/SECURITY_KEYS.md) · [Data retention](docs/DATA_RETENTION.md) |
| Operations | [Local development](docs/DEVELOPMENT.md) · [Web app on S3 and CloudFront](docs/DEPLOY_WEB.md) · [API container](docs/CONTAINER.md) · [Background worker](docs/WORKER.md) · [Terraform](docs/TERRAFORM.md) · [AWS plan](docs/AWS.md) |

## Not built yet

- A shared inbox for incoming WhatsApp messages. The WhatsApp webhook only handles delivery statuses and STOP replies.
- File storage (S3). Company documents are waiting on it; logos are stored in the database for now.
- Ideal customer profiles, and AI agents that use company knowledge.
- The data-retention purge job.
- Production deployment on AWS. The web export, API container, worker and Terraform are ready, but nothing is deployed from this repository.

## Working on this repository

[CLAUDE.md](CLAUDE.md) holds the working rules for contributors and coding agents. The main ones:
- Treat tenant and branch isolation as a security boundary.
- Enforce permissions and entitlements on the server.
- Change the schema only through migrations. Each migration gets a manual rollback script in `packages/database/sql/rollback/`.
- Add allowed and denied tests for every change.
- Never hard-code one industry's assumptions into shared features.

The active branch is `dev`; `main` receives reviewed releases.
