# Database Model

PostgreSQL is authoritative. All IDs are UUIDs; tenant-owned tables include `organisation_id`, timestamps, and applicable soft-delete fields. Contact phone/email are normalized and indexed; they are not globally unique because one person may legitimately exist in several organisations.

## Core entity relationship diagram

```mermaid
erDiagram
  ORGANISATION ||--o{ BRANCH : has
  ORGANISATION ||--o{ MEMBERSHIP : has
  USER ||--o{ MEMBERSHIP : joins
  ORGANISATION ||--o{ CUSTOMER : owns
  BRANCH ||--o{ CUSTOMER : associated
  USER ||--o{ CUSTOMER : assigned
  CUSTOMER ||--o{ CONSENT_RECORD : has
  CUSTOMER ||--o{ LEAD : generates
  ORGANISATION ||--o{ LEAD_STAGE : configures
  LEAD ||--o{ LEAD_EVENT : records
  USER ||--o{ LEAD_ASSIGNMENT : receives
  CUSTOMER ||--o{ FOLLOW_UP_TASK : schedules
  USER ||--o{ FOLLOW_UP_TASK : assigned
  ORGANISATION ||--o{ TAG : defines
  CUSTOMER ||--o{ CUSTOMER_TAG : tagged
  TAG ||--o{ CUSTOMER_TAG : assigned
  ORGANISATION ||--o{ AUDIT_LOG : records
  ORGANISATION ||--o{ INTEGRATION_EVENT : receives
```

## Core tables

| Table | Purpose and key constraints |
|---|---|
| organisations | Tenant identity, name, status, locale, timezone; UUID PK |
| branches | Tenant branches; unique `(organisation_id, name)`; composite tenant FK |
| users | Global login identity; normalized unique email |
| memberships | User-to-tenant membership, role, state; unique `(organisation_id,user_id)` |
| invitations | Hashed single-use token, expiry, inviter, accepted timestamp |
| role_permissions | Permission catalogue and tenant role grants; platform roles separate |
| customers | Minimal contact profile, source, branch, owner, status, consent summary cache; no clinical fields |
| customer_tags / tags | Tenant-scoped many-to-many labels |
| consent_records | Append-only grant/withdrawal evidence, purpose, channel, origin, policy version |
| lead_stages | Tenant-configurable ordered pipeline stages; unique stage key per tenant |
| leads | Customer link, source metadata, stage, priority, owner, converted/lost dates |
| lead_events | Append-only stage/source/priority/note event history; note length bounded |
| lead_assignments | Assignment history with actor and timestamps |
| follow_up_tasks | Due date, status, assignee, customer/lead links; composite tenant FKs |
| audit_logs | Actor, action, object, request ID, timestamp; avoid storing sensitive values |
| integration_events | Provider webhook event ID, payload digest, processing state; unique `(provider,event_id)` and tenant when known |

## Later integration tables

`channel_connections`, `conversations`, `messages`, `message_events`, `attachments`, `campaigns`, `campaign_audiences`, `campaign_messages`, `automation_workflows`, `automation_executions`, `subscriptions`, `invoices`, and `usage_records`. Keep raw webhook payloads minimized, encrypted, and short-lived; retain normalized event facts needed for reconciliation.

## Admin team

Platform-only tables (forced row-level security, `platform_only` policy):
- `PlatformAdmin`: `superAdmin` or a `PlatformRole`, plus `accessExpiresAt` and `lastActiveAt`.
- `PlatformAdminScope`: the organisations an admin is limited to. It names an organisation, but
  tenants can never see it.
- `PlatformAdminInvitation`: hashed single-use token; one pending invitation per email (partial
  unique index).

A CHECK keeps super admins free of end dates. See SECURITY.md, "Admin team access".

## Business templates and onboarding

Global catalogue: `Industry`, `BusinessCategory`, `BusinessSizeProfile`, `PlatformModule`,
`BusinessTemplate`, `BusinessTemplateVersion`. Anyone can read these; only the system context
writes them, and published versions are frozen.

Per organisation: `OrganisationProfile` (template, version, size, and a configuration copy),
`OrganisationModule` and `OrganisationWorkflow`, all protected by tenant row-level security.

Per user: `OnboardingSession`, with one in progress per user.

```mermaid
erDiagram
  Industry ||--o{ BusinessCategory : groups
  BusinessTemplate ||--o{ BusinessCategory : "used by (else default)"
  BusinessTemplate ||--o{ BusinessTemplateVersion : versions
  BusinessTemplateVersion ||--o{ OrganisationProfile : "created from"
  Organisation ||--o| OrganisationProfile : has
  Organisation ||--o{ OrganisationModule : switches
  PlatformModule ||--o{ OrganisationModule : catalogue
  Organisation ||--o{ OrganisationWorkflow : presets
  AutomationRule ||--o| OrganisationWorkflow : "runs (once approved)"
  User ||--o{ OnboardingSession : "saves progress"
  OnboardingSession ||--o| Organisation : creates
```

Integrity rules kept in the database:
- At most one session in progress per user.
- At most one published version per template, and at most one default template.
- Published and retired versions are frozen by a trigger.
- One organisation per completed session.
- Workflow presets reference their automation rule by (organisation, id).

Migration: `20261231073024_business_templates`. Rollback script:
`packages/database/sql/rollback/20261231073024_business_templates.sql`.
See [ONBOARDING.md](ONBOARDING.md).

## Indexing and retention

Indexes start with tenant ID for tenant-owned access, then common filters such as `(organisation_id,status,created_at)`, owner, branch, normalized phone/email, due date, stage order, and provider event ID. Use trigram/full-text search only after selecting privacy and performance implications. Define retention by data class and legal purpose before production; soft deletion is not a retention policy. Exports and webhook raw payloads need automatic expiration.

## Prisma schema

The MVP schema is in [`packages/database/prisma/schema.prisma`](../packages/database/prisma/schema.prisma). RLS policies require SQL migrations because Prisma does not model PostgreSQL policy definitions directly. Use composite tenant foreign keys in migrations where Prisma relation expressiveness is insufficient.
