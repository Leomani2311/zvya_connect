# System Architecture

## Decision summary

Build a modular monolith in a TypeScript monorepo. Next.js is the web application; NestJS is the versioned REST API; a separate worker process runs queued and scheduled jobs. PostgreSQL is the source of truth. Redis is introduced only for queues/cache/rate limits where needed. AWS managed services keep the pilot operationally small. Domain modules retain clear boundaries so high-volume integrations can later be extracted.

## Repository shape

```text
apps/web                 Next.js app, UI and server-side session handling
apps/api                 NestJS REST API, auth, tenant context, domain modules
apps/worker              SQS consumers, scheduled jobs, import/export jobs
apps/admin               Later isolated platform-operator console
packages/ui              Shared accessible UI components
packages/database        Prisma client, schema, migrations, tenant-aware access
packages/auth            Session/token and password utilities
packages/types           Shared transport/domain types
packages/integrations    Provider adapters; official APIs only
packages/validation      Shared Zod request and import schemas
packages/config          Typed environment and lint/build configuration
infrastructure/terraform AWS environments and policies
docs                     Product, API, security, operations documentation
```

## Runtime components and trust boundaries

```mermaid
flowchart LR
  U[Staff browser] -->|TLS| W[Next.js web]
  W -->|session-authenticated REST| A[NestJS API]
  A -->|tenant-scoped transactions| PG[(PostgreSQL)]
  A --> R[(Redis: limits/cache, optional)]
  A --> Q[SQS]
  Q --> X[Worker]
  X --> PG
  X --> S3[(Private S3: exports/attachments)]
  M[Meta webhooks] -->|verified signature| A
  A -->|outbound official APIs| P[Meta / payment provider]
  O[CloudWatch / error monitoring] -. telemetry .-> A
```

Browser code never receives provider access tokens or AWS credentials. The web server uses secure, HttpOnly, SameSite cookies and calls the API. Provider webhooks enter a dedicated endpoint, are verified against raw request bytes, recorded idempotently, then queued. A worker performs potentially slow provider calls and retries with bounded backoff.

## Domain modules

- Identity & access: users, sessions, invitations, role grants, audit events. Identity, organisation, membership and onboarding state are separate entities: an account exists before any organisation, and one person can belong to several organisations.
- Organisation: tenant lifecycle, branches, preferences, plan/limits.
- CRM: customers, tags, sources, consent events, custom fields (typed and bounded).
- Leads: pipeline stages, assignment history, status history, conversion.
- Tasks: reminders and task events.
- Inbox (later): channels, conversations, messages, attachments, delivery events.
- Campaigns (later): audience snapshot, consent eligibility, provider submission and event ledger.
- Integrations: encrypted connection metadata, OAuth lifecycle, webhook inbox/deduplication.
- Billing (later): local plan catalogue, provider customer/subscription/payment ledger.
- Business templates & onboarding (`apps/api/src/modules/onboarding`): a global catalogue (industries, business types, sizes, modules), versioned templates, a pure recommendation engine, per-user onboarding sessions, and one-transaction provisioning. Each organisation keeps a profile with a copy of its configuration, so template changes never reach existing organisations. Template administration is in the platform module. See [ONBOARDING.md](ONBOARDING.md).

## Tenant isolation

Every tenant-owned table carries `organisation_id`; composite foreign keys ensure related rows share a tenant. Authenticated request context resolves a member and organisation. Repository methods require a tenant context, with no global list method available to normal application code. PostgreSQL RLS is an additional control, not the only one: transaction-local tenant context is set on every request/job transaction and policies deny absent context. Background jobs carry tenant ID and validate ownership before work. Platform support access uses separate permissions, reason capture, time-bounded elevation, and audit logs.

### Modules and feature switches

Module gating reuses the feature switches rather than adding a second permission system. A feature is on for an organisation when all of these hold:

- the platform default allows it;
- the organisation's own override allows it;
- for organisations created from a template, at least one enabled module governs it (`PlatformModule.featureKeys`).

Every key an organisation can be entitled to is listed once, in the entitlement registry (`core/entitlement-registry.ts`): on/off features, capacities (members, customers, branches) and monthly allowances (messages, AI credits), each with a stable camelCase key, a type and whether the server enforces it yet. The feature switches are the registry's features. Keys are stored in overrides, defaults and module definitions, so they are never renamed or reused. A test checks the catalogue file against the registry, and the API logs an error at start-up for any module in the database that names an unknown key.

One rule decides each kind of entitlement: `composeFeatures()` for features (it also names the deciding layer) and `limitFromPlan()` for limits. `entitlementsFor()` (`core/entitlements.ts`) combines both with their reasons. `organisationFeatures()` computes this for `TenantGuard`, the API-key guard, the public enquiry form and the automation engine, so a switched-off module is refused on the server, not just hidden in the UI. Organisations without a template profile are unaffected.

```mermaid
flowchart LR
  S[Sign up: account only] --> V[Verify email] --> L[Sign in]
  L -->|no organisation| O[Onboarding wizard: autosaved session]
  O -->|confirm| P[Provision: one transaction]
  P --> D[Dashboard: modules decide navigation and features]
  T[(Published template version)] --> O
  T -. copied into .-> P
```

## API and application conventions

- `/api/v1`; JSON; UUIDs; ISO-8601 UTC timestamps; cursor pagination for growing collections.
- Validation at edge with DTO/Zod-compatible schemas; stable error envelope with request ID.
- Idempotency keys on imports, conversions, campaign scheduling, and provider event handling.
- Outbox/inbox pattern for reliable domain events and webhook deduplication.
- Optimistic concurrency (`updatedAt` or version) for concurrent lead/task updates.
- OpenAPI contract in `docs/openapi.yaml`; generated clients may be added when implementation begins.

## Reliability and operations

Use managed PostgreSQL with automated backups/PITR, SQS DLQ, worker visibility timeout, structured JSON logs, request/correlation IDs, metrics for queue age and provider error rates, and alarms for failed backups, rising 5xx, queue DLQ, and expiring integration tokens. Store uploads privately, inspect MIME/size, use short-lived signed URLs, and apply lifecycle deletion. Separate dev/staging/prod accounts or isolated AWS environments, KMS keys, secrets, and databases.

## Decisions intentionally deferred

No microservices, Kubernetes, event bus beyond SQS, mandatory Redis, or AI service in pilot. Confirm workload and team capacity before adopting them. OAuth app review, payment provider choice, and exact integration permissions are implementation gates.
