# Zyva Connect

Zyva Connect is a healthcare marketing CRM for Indian clinics and healthcare organisations. It handles customer relationships, leads, consent records, and follow-ups; it is not a clinical records or hospital management system.

## Documentation

- [PRD](docs/PRD.md) · [Architecture](docs/ARCHITECTURE.md) · [Database model](docs/DATABASE.md)
- [Prisma schema](packages/database/prisma/schema.prisma) · [OpenAPI contract](docs/openapi.yaml)
- [UI inventory](docs/UI_UX.md) · [AWS plan](docs/AWS.md) · [Security checklist](docs/SECURITY.md)
- [Roadmap and risks](docs/ROADMAP.md) · [Local development](docs/DEVELOPMENT.md)

## Current development slice

- TypeScript monorepo with Next.js web app, NestJS REST API, and Prisma/PostgreSQL package.
- Email/password registration with Argon2id, email verification and password recovery through AWS SES, hashed opaque sessions in HttpOnly cookies, and authentication throttling.
- Tenant membership checks on organisation-scoped customer, lead, follow-up, stage, branch, and dashboard endpoints.
- Initial web flows for sign-in/recovery, registration, customer entry/search/consent history, lead creation/stage movement, follow-up creation/completion, and a live dashboard.
- Integrations, campaigns, billing, imports, full permission matrix, audit coverage, RLS, invitations, and production operations are not implemented yet.

## Demo login

Run `pnpm demo:seed` after migrations to create the local demo workspace and two sign-in accounts, both with password `ZyvaDemo!2026`: `admin@zyvaconnect.com` (Owner) and `demo@zyvaconnect.com` (Sales Manager). The seed and visible login helper are restricted to local development and must never be enabled in production.

## Start locally

See [Local development](docs/DEVELOPMENT.md).
