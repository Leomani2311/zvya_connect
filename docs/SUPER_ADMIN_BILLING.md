# Super Administration, Subscription & Billing: Sprint 0 assessment

**Status:** Sprint 0 (discovery) reviewed. Sprints 1 (admin console) and 2 (admin team) done:
see the progress log at the end. Sprints 3 to 8 not started.

**Basis:** the codebase on branch `dev` at `2ef052a`, compared against the specification
"ZyvaConnect — Super Administration, Subscription & Billing".

---

## 1. Current state

### What exists and will be reused

| Spec area | What already exists | Where |
|---|---|---|
| Internal admin identity | `PlatformAdmin`, linked to the normal `User`. Admin emails must be on one domain (`SUPER_ADMIN_EMAIL_DOMAIN`). | `platform-access.ts`, `platform-admins.service.ts` |
| Separate admin sessions | Separate cookie (`zyva_admin_session`), sent only to `/api/v1/platform`. Idle timeout, maximum session length, optional IP allow-list. | `platform.guard.ts`, `platform.controller.ts` |
| MFA for privileged accounts | Two-step verification is **always** required for the admin console, and admins without it are taken through setup. | `auth.service.ts` (`platformMfaSetup`, `verifyMfaLogin`) |
| RBAC | `PlatformRole` with a fixed permission catalogue (`tenants.view/manage/enter`, `users.view/manage`, `plans.manage`, `settings.manage`, `templates.manage`, `audit.view`, `system.view`). The server enforces it with `@RequirePlatform`. | `platform-access.ts`, `platform.guard.ts` |
| Platform-owner protection | At least one active super admin always remains, enforced under an advisory lock. Admins can't remove themselves. Suspension and demotion end sessions and organisation access at once. | `assertSuperAdminRemains`, `endPlatformAccess` |
| Tenant management | List, detail with usage, create (sends an owner invitation), update, suspend and reactivate with a reason, per-organisation feature switches. | `platform.service.ts` |
| Support access | `TenantAccessGrant`: time-limited, needs a reason, can be ended early, and appears in the organisation's own audit log. | `enterTenant`, `endAccess` |
| User management | Search, suspend, delete, restore, sign out, send a password reset. | `platform.service.ts` `userAction` |
| Audit | `PlatformAuditLog` (append-only trigger) and the per-organisation `AuditLog` (append-only), written in the same transaction as the change. | `platform-audit.ts`, `audit.service.ts` |
| Product catalogue (functional) | `PlatformModule` (15 modules, dependencies, availability, `featureKeys`, `planCodes`), templates, industries and sizes. Managed in the admin console. | onboarding phases 1–3 |
| Entitlement enforcement | Feature switches: platform default, then the organisation override, then enabled modules. `organisationFeatures()` is checked by the server on every guarded route. | `core/features.ts` |
| Plans and limits | `Plan` (code, name, `priceMonthlyPaise`, `maxUsers`, `maxCustomers`) and `Organisation.planId`. `assertWithinLimit()` returns HTTP 402 when a limit is exceeded. | `schema.prisma`, `core/limits.ts` |
| Money convention | Integer paise already (`priceMonthlyPaise`). | `Plan` |
| GSTIN | `Organisation.gstin` (stored, unused). | `schema.prisma` |
| Reliable background work | Transactional outbox → SQS → worker, with retries. | `jobs/`, `WORKER.md` |
| Webhook deduplication | `IntegrationEvent` (provider, provider event id, payload digest, status), used for Meta. | `schema.prisma` |
| Usage signals | Messages per month, users and customers are counted on the tenant detail page. | `platform.service.ts` |

### What exists but is too thin

- **Admin console UI:** only the overview (`/platform`) and Business templates
  (`/platform/templates`) exist. The API already serves tenants, users, admins and roles,
  settings, plans, audit and sign-ins, but none of these has screens. That's the biggest gap
  for "selling" the platform.
- **Admin onboarding:** an admin can only be added once they already have a verified account.
  There are no email invitations for admins.
- **Permission granularity:** coarse keys such as `tenants.manage`. There are no scopes
  (selected organisations, modules or records), no temporary admin access, and no
  `export`/`approve` verbs.
- **Plans:** one monthly price and two limits. There are no annual prices, effective dates,
  currencies, versioning, bundles, add-ons or discounts.
- **Organisation status:** `ACTIVE`, `SUSPENDED` and `DELETED` only. There's no status history
  table; the audit log covers it.

### What does not exist

There are no subscriptions, checkout, payment provider, payment webhooks, invoices, credit notes,
refunds, tax calculation, usage metering, overage, approval workflows, revenue analytics, or a
customer billing portal. The roadmap lists "Razorpay or equivalent" as an undecided dependency.

---

## 2. Design proposal

### 2.1 Bounded contexts inside the existing modular monolith

No new services. Each context is a NestJS module with its own service boundary:

| Context | Module | Builds on |
|---|---|---|
| Internal administration and RBAC | `platform` (extend) | `PlatformAdmin`, `PlatformRole`, `PlatformGuard` |
| Tenant management | `platform` (extend) | existing tenant routes, `TenantAccessGrant` |
| Commercial catalogue | `billing/catalog` (new) | `PlatformModule` (functional modules), `Plan` (migrated) |
| Subscriptions | `billing/subscriptions` (new) | the catalogue |
| Entitlements | `core/features.ts` + `billing/entitlements` (new) | feature switches and modules (extend, not replace) |
| Payments | `billing/payments` (new) | outbox/worker, webhook inbox pattern |
| Invoicing and tax | `billing/invoices` (new) | |
| Usage metering | `billing/usage` (new) | messaging, AI insights, automation |
| Approvals | `platform/approvals` (new) | platform audit |

Contexts call each other through service interfaces and outbox events
(`subscription.activated`, `payment.captured`, `invoice.issued`, `usage.recorded`, and so on).
They never write each other's tables.

### 2.2 Entitlements are separate from billing

Today's `organisationFeatures()` stays the single place that decides access. It gains one more
input:

```text
feature on = platform default
           AND organisation override
           AND (no template profile OR an enabled module governs it)
           AND (no subscription OR the effective entitlements include it)   ← new
```

The `Entitlement` rows are derived from the **effective** subscription state by the entitlements
service. That happens only after a verified payment event, or under an explicit trial or
complimentary policy. Limits (seats, branches, customers, message and AI allowances) move from
`Plan` columns into entitlement limits, and `assertWithinLimit()` reads them.

**Backward compatibility:** organisations without a subscription keep today's behaviour.
Organisations on a legacy `Plan` keep their limits until they are migrated to a subscription.

### 2.3 Commercial catalogue versus functional modules

`PlatformModule` remains the **functional** unit: what the code can switch on. The commercial
catalogue sells those units:

- **Product.** ZyvaConnect itself.
- **Plan.** A base package. It includes modules and limits.
- **Purchasable module.** Points to one or more `PlatformModule` keys. It can be bought on its
  own.
- **Bundle.** Several modules at one price.
- **Add-on.** Capacity or a service: seats, branches, AI credits, messages, storage, premium
  support.
- **Price.** Belongs to one of the above. It has a currency (INR first), an interval (monthly
  or annual), an amount in paise, whether tax is included, and effective dates.
- **Discount or coupon.** Percentage or fixed amount, with a validity window and redemption
  limits.

Catalogue items have the states `DRAFT`, `ACTIVE` and `ARCHIVED`. Prices are never edited once
used: a new price with a new effective date replaces them. Subscription items and invoice lines
copy the price they were sold at, so historical invoices never change.

**Duplicate charges:** when a checkout is priced, a module that the chosen plan or a chosen bundle
already includes is removed from the cart and shown as "included". The server re-prices every
cart and ignores any totals sent by the client.

### 2.4 Subscription state machine

```text
TRIALING ─┬─> ACTIVE ─┬─> PAST_DUE ─> SUSPENDED ─> CANCELLED
PENDING  ─┘           ├─> CANCELLED (at period end or immediately) ─> EXPIRED
                      └─> (changes: upgrade now with proration / downgrade at renewal)
```

One active subscription per organisation. Every transition is a row in `SubscriptionChange`, with
the actor, reason and effective date. Suspension and cancellation never delete customer data;
they only reduce entitlements.

**Proration policy (decided, B4):**
- Upgrades and module additions take effect immediately and are charged pro rata by day for the
  rest of the period.
- Downgrades and removals take effect at renewal.
- No refunds for unused time, except when a Billing Admin issues one through an approval.

### 2.5 Payments

- **Provider: Razorpay** is proposed. It's the one the roadmap names, it suits Indian customers,
  supports UPI, cards and netbanking, and has a subscriptions API. This is a decision to confirm.
- **Behind an interface:** a `PaymentProvider` interface sits between the billing code and the
  provider. A provider for tests implements it too, so every flow can be tested without real
  money.
- **Checkout:** the server creates the order or subscription and the browser opens Razorpay
  Checkout. The server verifies the payment signature, and the webhook confirms it. Only the
  verified event activates entitlements.
- **Webhooks:**
  - checked against the raw body's HMAC
  - recorded once, keyed by provider event id (`PaymentProviderEvent`, like `IntegrationEvent`)
  - processed by the worker idempotently
- **Stored data:** only provider references are stored, never card data.
- **Reconciliation:** a daily job compares provider records with ours and opens exceptions.

### 2.6 Invoices and GST

- **Invoice numbers:** sequential per financial year (for example `ZC/2026-27/000123`),
  allocated in the issuing transaction from a counter table.
- **Lines:** each line keeps its own HSN/SAC code (SaaS: 998314, to be confirmed),
  price snapshot and tax amounts.
- **Tax split:**
  - CGST and SGST when the customer's state matches Zyva's registered state; otherwise IGST.
  - The rate is configurable, 18% proposed.
  - Prices can be tax-inclusive or tax-exclusive.
- **Credit notes and refunds:** these are new documents. Issued invoices are never edited.
- **PDF:** generated by the worker and stored in private S3, downloaded through short-lived signed
  URLs.
- **Professional review:** a finance or tax professional must review the tax rules before
  production. Tests prove the arithmetic, not compliance.

### 2.7 Usage metering

- **Meters:** `ai_credits`, `whatsapp_messages`, `sms`, `email`, `api_calls`,
  `automation_runs`, `storage_mb`. Seats and branches are counted live.
- **Recording:** usage is written in the same transaction as the action, keyed by source event
  id, so it can't be counted twice. A daily job rolls it up into `UsageSummary`.
- **Allowances:** allowances come from entitlements. Warnings go out at configurable thresholds
  (for example 80% and 100%).
- **Overage:** blocked unless the organisation has explicitly accepted overage pricing.
- **Recommendations:** add-ons and bundles are suggested but never bought without an explicit
  checkout.

### 2.8 Approvals

An `ApprovalRequest` is created for configured action types:
- refunds above a threshold
- discounts above a percentage
- suspending an organisation
- making someone a super admin
- price changes on an active plan

The action runs only once the required approvers have approved. Nobody can approve their own
request. Approvals, rejections and their reasons are all audited.

### 2.9 RBAC extension

Keep `PlatformRole` and add:

- **More permission keys** in the same `resource.verb` format: `billing.view`, `billing.manage`,
  `catalog.manage`, `subscriptions.manage`, `payments.refund`, `invoices.issue`,
  `approvals.decide`, `admins.manage`, `analytics.view`, `exports.run`.
- **Scopes.** `PlatformAdminScope` rows limit an admin to selected organisations, or to selected
  modules for catalogue work. With no scope rows, access is global. The guard and the services
  check scope; list endpoints filter by it.
- **Temporary access.** `PlatformAdmin.accessExpiresAt`.
- **No self-escalation.** An admin can grant only permissions they hold. Only super admins can
  create or change super admins, and that can require approval.
- **Admin invitations.** Admins can be invited by email with a token that expires in 7 days and
  can be used once. The invitation creates the account if needed. It reuses the invitation token
  pattern from `Membership`.

---

## 3. Proposed data model (new tables)

All money is in integer paise. Every table that belongs to an organisation has `organisationId`
and gets tenant row-level security. Catalogue tables are platform-only, like the template
catalogue.

| Context | Tables |
|---|---|
| Admin | `PlatformAdminInvitation`, `PlatformAdminScope`; columns `PlatformAdmin.accessExpiresAt` and `PlatformAdmin.lastActiveAt` |
| Catalogue | `BillingProduct`, `BillingPlan` (with `BillingPlanModule` and `BillingPlanLimit`), `BillingModule` (links to `PlatformModule` keys), `BillingBundle` with `BillingBundleItem`, `BillingAddon`, `BillingPrice`, `BillingDiscount` |
| Subscription | `BillingCustomer` (per organisation: billing name, GSTIN, state, email), `Subscription`, `SubscriptionItem` (with a price snapshot), `SubscriptionChange`, `Entitlement` |
| Payments | `PaymentTransaction`, `PaymentProviderEvent`, `PaymentMethodReference`, `RefundRecord`, `ReconciliationException` |
| Invoicing | `Invoice`, `InvoiceLine`, `CreditNote`, `CreditNoteLine`, `DocumentSequence`, `TaxSetting` (platform: GSTIN, state, rates, SAC) |
| Usage | `UsageMeter`, `UsageRecord` (unique per source event), `UsageSummary` |
| Approvals | `ApprovalPolicy`, `ApprovalRequest`, `ApprovalAction` |

**`Plan` migration:** existing `Plan` rows become `BillingPlan` rows with a monthly price.
`Organisation.planId` stays readable for one release ("expand, then contract").

---

## 4. Admin console structure

Built as a proper shell under `/platform` with a sidebar, using the same design system. The spec's
navigation is adapted to what will exist:

```text
Overview
Organisations ─ All · Suspended · Support access
Admin team    ─ Directory · Invitations · Roles & permissions
Products      ─ Modules · Business templates (exists)
Billing       ─ Plans & pricing · Bundles · Add-ons · Discounts · Subscriptions ·
                Payments · Invoices & credit notes · Usage
Approvals
Security & audit ─ Platform audit · Sign-ins
Analytics     ─ Revenue (MRR, ARR, churn, collections) · Customers
Settings      ─ Feature defaults · Sign-up · Tax
```

Customer organisations get **Settings → Plan & billing**: current plan, modules, usage, invoices,
upgrades and add-ons with itemised pricing, and checkout.

---

## 5. Sprint plan

Sizes are relative: S is about one working session, M two or three, L four or more.

| Sprint | Content | Size | Depends on |
|---|---|---|---|
| 1 | Admin console shell and navigation. Screens for organisations, users, admins and roles, audit and sign-ins (APIs exist). New permission keys. | M | none |
| 2 | Admin invitations, scopes, temporary access, no-self-escalation rules, access history. | M | 1 |
| 3 | Organisation management: filters, subscription summary, status history, support assignment, scope-aware lists. | S–M | 2 |
| 4 | Commercial catalogue: plans, modules, bundles, add-ons, prices, discounts, versioning, duplicate-charge rules. Migrate `Plan`. | L | 1 |
| 5 | Subscriptions, entitlements, customer billing portal, test provider, state machine, proration. | L | 4 |
| 6 | Razorpay checkout, webhooks, reconciliation, invoices, GST, credit notes, refunds, PDF. | L | 5 and **decisions B1–B3** |
| 7 | Usage metering, allowances and overage, approvals, revenue analytics, recommendations. | L | 5, 6 |
| 8 | End-to-end and security review, release checklist, runbooks, feature-flagged pilot. | M | all |

Sprints 1 to 5 can be built and fully tested without a payment account. Sprint 6 needs one.

---

## 6. Risks

| Risk | Mitigation |
|---|---|
| GST rules applied wrongly | Configurable rates and state logic, tests for each case, review by a tax professional before go-live (a blocking item). |
| Paid access granted without payment | Entitlements change only from verified webhook events or an explicit trial or complimentary policy. Tests cover forged and repeated events. |
| Duplicate charges or invoices | Idempotency keys on checkout. Webhooks are unique per provider event id, and invoice sequences are allocated in a transaction. |
| Existing organisations lose access | No subscription means today's behaviour. Migration is opt-in per organisation. |
| Admin privilege escalation | Grants limited to the granter's own permissions, super-admin changes protected, approvals, tests for each boundary. |
| Scope creep | Ship sprint by sprint behind the `billing` feature flag (a platform setting), off by default. |

## 7. Rollback approach

Each sprint is one additive migration with a tested rollback script in
`packages/database/sql/rollback/`, like the onboarding migration. Billing stays behind a platform
switch: turning it off restores today's behaviour without touching data. Financial tables are
append-only once in use; rolling back the schema of a live billing system means restoring a
snapshot, never dropping tables.

---

## 8. Decisions and inputs needed

| # | Decision | Needed for |
|---|---|---|
| B1 | Payment provider: Razorpay (proposed), or another. **Decided: later.** Sprints 1–5 are built against the provider interface and the test provider. | Sprint 6 |
| B2 | Razorpay test-mode key id, secret and webhook secret (in `.env`, never in code) | Sprint 6 |
| B3 | Zyva's GSTIN, registered state, SAC code and rate, and the legal name and address on invoices | Sprint 6 |
| B4 | Proration and refund policy. **Decided:** upgrades and added modules take effect now, charged pro rata by day; downgrades and removals take effect at renewal; refunds only through an approved Billing Admin action. | Sprint 5 |
| B5 | Trial: length, and whether a card is needed | Sprint 5 |
| B6 | Initial plans and prices (they can also be entered later in the console; nothing is hardcoded) | Sprint 4 |
| B7 | Which actions need approval, and the thresholds | Sprint 7 |

---

## 9. Progress log

### Sprint 1: admin console (done)

- One console layout (`apps/web/src/components/platform-shell.tsx`) for every `/platform` page:
  sidebar of the sections the admin's permissions allow, session expiry, sign-out, mobile menu.
  Hiding a section is for clarity only; the API checks the same permission on every request.
- Screens on existing APIs: overview, organisations (search, status filter, paging, create with
  owner invitation, detail with usage, plan, features, suspend/reactivate with a reason, members,
  time-limited support access), users (list, detail, account actions, sessions, sign-ins), admin
  team and roles (super admins only), plans and settings, platform audit and sign-in history,
  system health. Business templates moved into the same layout.
- API change: `GET /platform/auth/me` allows 120 requests a minute (it was under the sign-in
  limit, which every console page load counted against). Test added.
- No new permission keys yet: the scoped keys (billing, finance, support) arrive with the
  features they guard, starting in Sprint 2. No migrations in this sprint.

### Sprint 2: admin team (done)

- **Permission `admins.manage`.** Lets an admin manage admins who are not super admins, giving
  at most the permissions they hold. Nobody changes their own access. Super admins and roles
  stay super-admin only. The full rules are in SECURITY.md, "Admin team access".
- **Organisation scope.** `PlatformAdminScope` limits an admin to selected organisations; scoped
  admins keep only `tenants.*` and `users.*` permissions. Module scopes for catalogue work were
  in the design and are left until there is catalogue work to limit (Sprint 4).
- **Temporary access.** `PlatformAdmin.accessExpiresAt`. `lastActiveAt` is shown on the team page.
- **Invitations by email.** `PlatformAdminInvitation`, job `email.platform_invitation`, and the
  public page `/platform-invite`. Accepting creates the account if needed.
- **Migration.** `20261231091344_admin_team`, with the rollback script
  `sql/rollback/20261231091344_admin_team.sql`. Rolling back suspends limited and temporary
  admins first, because dropping the limits would widen their access.
- **Not done.** Approval for making someone a super admin needs the approvals engine
  (Sprint 7).

### Sprint 3: organisation management (done)

- **Status history.** `OrganisationStatusChange`, append-only like the audit logs. Every suspend
  or reactivate needs a reason of at least 5 characters. The migration backfills earlier
  changes from the platform audit log; a missing reason reads "Not recorded (before status
  history)".
- **Lifecycle states.** The states stay ACTIVE, SUSPENDED and DELETED. Trial, past due and
  cancelled are subscription states, so they come with subscriptions (Sprint 5, design 2.4)
  and not as organisation states. This keeps one source of truth.
- **Internal notes.** `OrganisationNote`, never shown to the organisation (platform-only
  row-level security). The author can pin a note, and so can an admin with `tenants.manage`.
  Only the author or a super admin can delete one. The audit log records only that a note
  exists, never its text.
- **Support timeline.** `GET /platform/tenants/:id/timeline` merges the platform audit for the
  organisation with its notes, newest first.
- **Support owner.** `Organisation.supportOwnerUserId`. It must be an active admin who can see
  that organisation.
- **List filters and sorting.** Filters: plan (or none), industry, support owner (mine,
  unassigned, a named admin) and created date range. Sorts: newest, oldest, name and most
  members.
- **CSV export.** New permission `exports.run` (scopable), which also needs `tenants.view`.
  Limits: at most 5,000 rows and 10 exports a minute. Each export is recorded with its filters
  and row count. Cells are protected against CSV formula injection.
- **Bulk actions.** Suspend, reactivate, or assign a support owner for up to 50 organisations,
  at most 10 bulk requests a minute. Each organisation goes through the same checks, history
  and audit as a single change. The result lists what was done, skipped or failed. A scoped
  admin's requests for other organisations fail with "Not found".
- **Entitlement view.** The organisation page shows the plan's list price and its limits
  (used against maximum), plus the template modules and their status. Billing is shown as
  "not set up" until Sprint 5.
- **Migration.** `20261231095153_organisation_management`, with the rollback script
  `sql/rollback/20261231095153_organisation_management.sql`. The rollback deletes notes,
  support owners and the status history. Status changes also stay in the platform audit log.

### Sprint 4: catalogue and pricing (in progress)

Order decided on 2027-01-01: registry first (the toolkit's `CLAUDE.md` order), then one
entitlement check, then super admin views and limit overrides, then the catalogue with clearly
marked placeholder plans and prices. Each phase needs its own go-ahead.

- **4a. Entitlement registry (done).** `core/entitlement-registry.ts` lists every entitlement:
  - 9 on/off features. These are the existing switches: same keys and labels.
  - Capacities: `users`, `customers`, `branches`.
  - Monthly allowances: `messagesPerMonth`, `aiCreditsPerMonth`.

  `enforced` is true only where the server checks it today: all features, plus `users` and
  `customers`. The others are listed so plans can name them, and limit nothing yet.
  `catalogueProblems()` reports modules that govern an unknown key or depend on a missing
  module. A test runs it on the catalogue file and on the database, and the API logs any
  problems at start-up without refusing to start. No migration, no API change, and no change
  in behaviour.
- **4b. One entitlement check (done).** Each kind of entitlement now has one rule:
  - **Features:** `composeFeatures()` in `core/features.ts` applies the platform default, then
    the organisation's switch, then (for templated organisations) its modules. It names the
    layer that decided each feature: `platform_default`, `organisation_override` or `module`.
    A module is named only when it switched off something the earlier layers allowed.
    `organisationFeatures()`, which the guards use, now just reads that result.
  - **Limits:** `limitFromPlan()` in `core/limits.ts` is the only place that maps registry keys
    to plan columns. The source is `plan`, `no_plan` (legacy unlimited) or `not_enforced`.
    `assertWithinLimit()` uses it, with the same 402 message as before.
  - **Combined:** `entitlementsFor(organisationId)` in `core/entitlements.ts` returns every
    feature and limit with its source, for the admin views in 4c. It covers organisation
    entitlements only: user permissions and tenant scope stay separate checks.
  - The duplicate rule `effectiveFeatures()` is removed. No migration, no API change, and no
    change in behaviour; tests check that the guard's answers equal the resolver's.
- **4c. Super admin views and limit overrides (done).**
  - **Registry page:** "Entitlements" in the admin console (`tenants.view`) lists every key, its
    type and unit, and whether it is enforced. API: `GET /platform/entitlements/registry`.
  - **Organisation page:**
    - The organisation detail response gains `entitlements` (every feature and limit with its
      source, plus usage) and `limitOverrides`.
    - The "Plan and limits" panel shows used against maximum, the plan amount plus extra, and
      the limits not enforced yet.
    - Each feature shows why it is on or off: platform default, set for this organisation, or
      off because its module is not switched on.
  - **Limit overrides:** `OrganisationLimitOverride` adds extra capacity on top of the plan.
    - Only enforced limits (`users`, `customers`), from 1 to 1,000,000.
    - A reason is required; the optional end date must be within 5 years.
    - Revoking also needs a reason and keeps the row; a guarded update stops a second revoke.
    - Extras never change an unlimited limit ("no effect while there is no plan limit").
    - The 402 message names the extra: "allows 7 team members (including 5 extra from Zyva)".
    - Routes: `POST /platform/tenants/:id/limit-overrides` and `.../:overrideId/revoke`
      (`tenants.manage`, scoped). The platform audit records who, why, the extra, the end date
      and the maximum before.
  - **Row-level security:** the organisation can read its own overrides (its limit checks run
    in its context) but never add, change or delete one; only the admin console writes. The
    database also checks the extra's range, the key format and that a revoke has a reason.
  - **Migration:** `20270101082508_limit_overrides`, with the rollback script
    `sql/rollback/20270101082508_limit_overrides.sql`. Rolling back drops all overrides, so
    organisations fall back to their plan limits at once.
- **4d. Commercial catalogue with placeholder data (done).** Sprint 4 is complete.
  - **Tables:** `CatalogueItem`, `CatalogueVersion`, `CataloguePrice` and `CatalogueDiscount`,
    all platform-only.
  - **Deviation from the design (section 3).** One item table, with a `kind` of plan, module,
    bundle or add-on, instead of separate `BillingPlan`, `BillingModule`, `BillingBundle` and
    `BillingAddon` tables. They share everything except contents, and contents live in the
    version.
  - **Contents:** a version holds `{ moduleKeys, featureKeys, limits }`, written in registry and
    module keys, never in display labels. The rules are in `contentProblems()`:
    - Plans include every core module and their modules' dependencies, and state every registry
      limit, as a number or unlimited (a missing limit is never read as unlimited).
    - A feature that a module governs comes with that module.
    - Module items and bundles sell non-core modules only, with no limits.
    - An add-on raises exactly one limit, by at least 1.
  - **Versions:** a draft can be saved with problems, which are shown; publishing requires none.
    A published version is frozen by a database trigger (`zyva_catalogue_version_frozen`) and
    the version it replaces is retired. An item has at most one draft.
  - **Prices:** INR, in paise, monthly or annual, with a flag for whether GST is included, and a
    start and end. A price is never edited (trigger `zyva_price_immutable`). A new price ends the
    open one for the same interval when it starts. A price that is scheduled but has not started
    can be removed, and the previous price then runs on. At most one open price per item and
    interval (unique index). Price changes for one item are serialised with a row lock.
  - **Activation:** an item needs a published version and a current price. Placeholder items and
    discounts cannot be activated until the placeholder flag is cleared, and the flag cannot be
    set again. An item or discount never goes back to draft. Kind and code never change.
  - **Discounts:** percentage (in basis points) or a fixed amount, valid from and to, a maximum
    number of uses, and the item codes they apply to (empty: every item). Code, kind, value and
    what it applies to are fixed once created. Redemptions are counted from Sprint 5.
  - **Admin console:** Plans & pricing (`plans.manage`, hidden from scoped admins), with tabs
    for plans, modules, bundles, add-ons and discounts. The item page has a draft editor (modules,
    features no module covers, limits), the list of problems, publishing, version history and
    prices.
  - **Placeholders:** `pnpm catalogue:placeholders` adds 3 plans, a module, a bundle, 2 add-ons
    and a `LAUNCH20` discount, all marked as placeholders and left as drafts. It is idempotent.
    The values are invented.
  - **Legacy plans:** organisations still use `Plan` (Plans & settings) for their limits. Moving
    them to catalogue plans happens with subscriptions in Sprint 5 ("expand, then contract").
  - **Migration:** `20270101083613_commercial_catalogue`, with the rollback script
    `sql/rollback/20270101083613_commercial_catalogue.sql`. Rolling back drops the whole
    catalogue; nothing is sold from it yet.
- **Sprint 5 decisions (2027-01-01).**
  - Trials last 30 days and need no card.
  - Payments are manual at first: trials, complimentary subscriptions, and manual payments that
    an admin confirms. Online payment comes in Sprint 6.
  - Existing organisations keep their limits until an admin assigns a catalogue plan.
  - When a trial or subscription lapses, the organisation keeps its core modules and its data.
- **5a. Subscription records (done).**
  - **Tables:**
    - `Subscription`: status, source, interval, period, trial end, whether to cancel at period
      end, and the end date.
    - `SubscriptionItem`: the plan or an extra. Each item pins the frozen catalogue version and
      copies the code, name and price it was sold at.
    - `SubscriptionChange`: an append-only log of who did what, and why.
  - **State machine:**
    - Trial can become active, expired or cancelled.
    - Active can become past due, expired or cancelled.
    - Past due can become active, expired or cancelled.
    - Cancelled and expired are final.
    - The same rules are enforced by `canTransition()` and by the trigger `zyva_subscription_rules`.
  - **Other database rules:**
    - At most one live subscription per organisation (partial unique index) and one current plan
      per subscription.
    - Subscriptions and their items are never deleted. An item can only be marked removed, once.
    - An item's organisation must match its subscription's.
  - **Admins (`tenants.manage`, within their scope)** can start a 30-day trial or a
    complimentary subscription (optionally with an end date) on an active, non-placeholder plan
    with a published version. They can add or remove modules, bundles and add-ons, and cancel
    now or at the end of the period. Every action needs a reason and is audited.
    - Paid (manual) subscriptions can't be started here: they start from a confirmed payment
      (5d). The API refuses `source: MANUAL`.
    - Extras that the plan already includes are refused, so nothing is paid for twice.
  - **Row-level security:** an organisation can read its own subscription and items. The change
    log, with admins' reasons, is platform-only.
  - **Entitlements are unchanged in 5a.** Subscriptions are recorded only; 5b makes them decide
    entitlements.
  - **Admin console:** a Subscription panel on the organisation page.
  - **Migration:** `20270101090529_subscriptions`, with the rollback script
    `sql/rollback/20270101090529_subscriptions.sql` (tested).
- **5b. Subscriptions decide entitlements (done).**
  - **One place reads the terms:** `core/subscription-terms.ts`, in one of three states:
    - `none`: the organisation never subscribed. The legacy plan and switches apply, unchanged.
    - `in_force`: a live subscription whose period hasn't run out. Its modules are the plan's,
      the extras' and the core ones. Features that no module governs must be on the plan's list.
      Each limit is the plan's value plus add-ons times their quantity.
    - `lapsed`: the subscription ended, or its period ran out (even before a job expires it).
      Only core modules remain, plus features marked `keepWhenLapsed` in the registry (today:
      import and export, so data can be taken away). Limits are the last plan's values without
      add-ons. Nothing is deleted.
  - **Admin limit overrides still add on top in every state.** A limit that the plan doesn't state
    counts as 0, never as unlimited.
  - **The feature rule (`composeFeatures`)** gains a subscription layer between the
    organisation's switch and its own module switches. Like the module layer, it can only switch
    features off. Its source is `subscription`.
  - **The limit rule (`resolveLimit`):** the sources are subscription, lapsed, plan or no_plan,
    with `planMax`, `addons` and `extra`. `assertWithinLimit` uses it. The 402 message names any
    add-ons and, after a lapse, says that the subscription has ended.
  - **Module switches:** a templated organisation can't switch on a module its subscription
    doesn't include. The response is 402 with the code `MODULE_NOT_IN_PLAN`. The workspace
    overview gives `inPlan` for each module, and the Modules settings page shows "Not in your
    plan".
  - **Members and customers over a new, lower limit are never removed.** Only adding more is
    refused.
  - **Performance:** the terms are read on each guarded request (one query, plus the core-module
    list). If it becomes a cost, add a short per-process cache, like the feature defaults have.
  - **Roll back:** deploy the 5a build. No schema change.
- **Change of plan (2027-01-01): Cashfree.** Online payment uses the Cashfree Payment Gateway.
  Customers pay for each period at checkout; there is no auto-debit mandate. Paid features
  switch on only after Cashfree's signed webhook arrives and the order is checked with Cashfree's
  order API. The customer-facing subscription page is set up by admins:
  - which plans and extras appear, in what order, and which one is recommended;
  - the texts;
  - the billing options: monthly, annual or both, and whether customers can pay themselves or
    must contact sales;
  - online payment on or off, and test or live mode.

  The rest of Sprint 5: 5d is that page's setup and the customer's Plan & billing page; 5e is
  Cashfree checkout, renewals and the manual-payment fallback. There are no sandbox keys yet, so
  tests use simulated Cashfree responses.
- **5c. 30-day trial for new organisations (done).**
  - **Setting:** the trial plan is chosen under Plans & settings and stored in the
    `billing.trialPlan` platform setting (`settings.manage`, audited). Only a sellable plan can be
    chosen: active, not a placeholder, with a published version.
  - **Sign-up:** onboarding starts the trial inside the transaction that creates the organisation
    (`startSignupTrial`). The log records it as the system. No trial starts when no plan is
    chosen, or when the chosen plan can no longer be sold; the console warns about the second
    case. The organisation then keeps the legacy rules. Organisations that admins create get a
    subscription from an admin.
  - **Period end** (`expireDueSubscriptions`, run by the worker every 5 minutes):
    - A subscription set to end with its period is cancelled.
    - Trials and complimentary subscriptions expire.
    - An active paid subscription becomes past due. The grace period and renewal come in 5e.
    - Each move is a guarded update in its own transaction, so it is safe with several workers and
      when run again. Features and limits don't wait for it: a period that has run out already
      counts as lapsed.
  - **No schema change.** To roll back, deploy the 5b build; clearing the trial plan stops new
    trials.
- **5d. Subscription page set up by admins, and Plan & billing for customers (done).**
  - **Admin console:** a new page, Subscription page (`plans.manage`), saved in the
    `billing.storefront` platform setting. Its configuration (`core/storefront.ts`, a strict
    schema) covers:
    - whether plans are shown at all, plus the headline, description and a note under the plans;
    - which billing periods are offered (monthly, yearly or both) and a yearly savings label;
    - the GST rate, in basis points (default 18%);
    - whether customers change plan by contacting sales (with a contact email) or by paying
      online themselves;
    - online payment on or off, in test or live mode;
    - the ordered items, each with an optional badge and up to 8 highlights. At most one plan is
      recommended.
  - **Saving:**
    - Each save is audited.
    - A save must name the version it was based on; an older version gets a 409.
    - The page never holds prices: the strict schema refuses any extra field.
    - Placeholder and inactive items are refused. Payments can't be switched on unless the server
      has Cashfree keys for that mode (`CASHFREE_TEST_APP_ID` and `CASHFREE_TEST_SECRET_KEY`, or
      `CASHFREE_LIVE_…`). The console shows only whether keys are set.
  - **Shown to customers:** an item appears only while it is active, not a placeholder,
    published, and has a current price for an offered period. Otherwise it is left out, and the
    console lists it with the reason.
  - **Totals:** `quote()` works them out on the server in whole paise. GST is added to prices that
    exclude it and taken out of prices that include it. The yearly saving is 12 monthly totals
    minus the yearly total.
  - **Customers:** `GET /organisations/:id/billing` needs a new tenant permission,
    `billing.manage` (owners and admins have it; custom roles can be given it). It returns the
    organisation's own subscription (no admin reasons), its usage against its limits, and the
    offer. The Plan & billing page under Manage shows the current plan, or a trial or lapsed
    notice, the usage, and cards with the total and its GST breakdown. It never shows one period's
    price under another period's heading. "Contact us" opens an email to sales; the online
    payment button stays off until 5e (`paymentsAvailable: false`).
  - **No schema change.** To roll back, deploy the 5c build. The setting row is then unused.

### Sprint 5e-1: paying online with Cashfree (done)

- **Model:** pay per period through Cashfree's payment page. Nothing is debited automatically:
  each month or year is a new payment. Plan changes, proration, reminders and recording offline
  payments come in 5e-2.
- **Data (migration `20270101115717_payments`):**
  - `PaymentOrder`: one attempt to pay. The lines, net, GST and total are fixed when it is created
    (from the catalogue and the subscription page, never from the browser). A trigger makes the
    purchase fields unchangeable and allows only CREATED → FAILED / PAID / EXPIRED / CANCELLED and
    FAILED → PAID / EXPIRED / CANCELLED. Rows are never deleted. Organisations can read their own;
    only the platform writes.
  - `PaymentEvent`: every signed Cashfree webhook, once (append-only, platform only).
  - `SubscriptionSource` gains `ONLINE`.
  - Rollback: `sql/rollback/20270101115717_payments.sql`; it refuses while ONLINE subscriptions exist.
- **Checkout:** `POST /organisations/:id/billing/checkout` (`billing.manage`, 10 a minute,
  10 orders an hour per organisation). It takes the plan, period, extras and a mobile number. The
  server checks everything is on the page for that period and refuses extras the plan already
  includes. The same checkout twice returns the same open order. The order row is written first,
  then Cashfree's order is created with the row id as its idempotency key; if that fails, the row is
  cancelled and the customer gets a 502. A complimentary subscription, or a different plan while
  one is paid, gets 409 `PLAN_CHANGE_UNAVAILABLE`. Renewing opens 15 days before the period ends.
- **Confirmation:** a payment is applied only after Cashfree's order API says PAID for exactly the
  order's amount in INR. That check runs on the signed webhook (`POST /webhooks/cashfree`) and when
  the customer comes back (`GET …/billing/orders/:orderId`). Webhooks need a valid
  `x-webhook-signature` for the test or live secret and a timestamp within 3 days. A different
  amount sets `problem` and is never applied.
- **Applying (one transaction, rows locked):** a new payment cancels a trial and starts an ONLINE
  subscription for one period. A renewal extends the same subscription from the end of the paid
  period (or from now, once past due). If another subscription became live in the meantime, the
  payment is recorded as PAID with a `problem` and left for a person to settle.
- **Grace:** a paid subscription whose period ends goes PAST_DUE and keeps working for 7 days, then
  expires. The sweep no longer lets subscriptions in grace fill its batch.
- **Web:** Choose opens a confirmation with the lines, GST and total, optional extras and the mobile
  number, then hands over to Cashfree's checkout script. On return the page checks the order until
  it settles. A Renew button appears in the renewal window.
- **Configuration:** `CASHFREE_TEST_APP_ID`, `CASHFREE_TEST_SECRET_KEY`, `CASHFREE_LIVE_APP_ID`,
  `CASHFREE_LIVE_SECRET_KEY`, optional `CASHFREE_API_VERSION` (default `2025-01-01`) and
  `CASHFREE_NOTIFY_URL` (https only). Keys stay on the server.
- **Not yet verified against Cashfree itself:** all tests use a simulated Cashfree. Before turning
  payments on: run one sandbox payment end to end, confirm the API version, register the webhook
  URL, whitelist the domain and check the content security policy (docs/DEPLOY_WEB.md).

### Sprint 5e-2: plan changes, reminders and recorded payments (done)

- **Rule (decided earlier): upgrade now, everything else at renewal.** `billing/orders.ts` `decide()`:
  - no paid plan (none, a trial, one that ended): NEW;
  - paid, in the 15-day renewal window or past due: RENEWAL with any plan, extras and billing period;
    the new period starts when the paid one ends, and different items switch then;
  - paid, mid-period, same billing period, worth more per period: CHANGE. The charge is the
    difference in net price per period × the share of the paid time left (now to the period end,
    over the latest paid period), plus GST, in whole paise. Current items are valued at the prices
    they were bought at. The items change as soon as it is paid; the period does not move;
  - anything smaller, fewer extras or another billing period mid-period: 409 `CHANGE_AT_RENEWAL`,
    with the date renewing opens. A renewal already paid with other items blocks further changes
    (409 `ALREADY_RENEWED`).
- **Migration `20270101125529_payment_changes`:** `PaymentMethod` (CASHFREE, MANUAL), purpose
  `CHANGE` with its `basis` (what the charge was worked out from), `reference` for manual payments,
  `switchAt`/`switchedAt` for renewals that switch items. Checks tie each method to its fields; the
  trigger keeps the new fields unchangeable or set once; a manual reference is unique per
  organisation (case-insensitive). Rollback: `sql/rollback/20270101125529_payment_changes.sql`
  (refuses while manual, upgrade or switching payments exist).
- **Customers:** `POST /organisations/:id/billing/quote` returns what paying would be now (the
  dialog shows only these server numbers). Plan cards say Change to this plan, Renew or Switch at
  renewal; extras get Add to my plan mid-period. Plan & billing shows what the next paid period
  brings. An upgrade paid after the subscription changed is recorded with a `problem`, not applied.
- **Applying** is shared by Cashfree and recorded payments (`applyOrder`, one transaction, rows
  locked).
- **Reminders:** by email, a week and a day before a paid period ends and once in the grace week
  (docs/WORKER.md).
- **Recorded payments:** new platform permission `payments.record` (can be limited to
  organisations). `POST /platform/tenants/:id/subscription/payments` takes plan, period, extras,
  the amount received, the reference, the date (within 90 days) and a reason. The amount must equal
  the catalogue total with GST (400 `AMOUNT_MISMATCH` gives the expected amount; no discounts yet).
  It starts a MANUAL subscription (replacing a trial) or renews the paid one from the end of its
  period at any time; a complimentary plan must be cancelled first. Items not on the customer page
  can be sold. Audited as `platform.payment_recorded`. The admin subscription panel lists the
  organisation's payments, with any that need attention.
- **Not in 5e-2:** invoices and credit notes, discounts, refunds, and credit for downgrades (a
  smaller plan simply starts at renewal).


### Sprint 6: GST invoices (done)

Decisions (2027-01-01): Zyva's supplier details are set by super admins, not in `.env`; customers' GSTIN and address are optional; numbers run per financial year; invoices are a printable page (the browser saves PDF), with no PDF library on the server.

- **Seller details** (`PlatformSetting billing.seller`, `settings.manage`, Plans & settings → Invoice details): legal name, GSTIN (check character verified, must match the state), address, state, SAC for the lines (default 998314, to be confirmed with the accountant), number prefix (1–4 characters), optional email. Saved with an optimistic check and audited with before and after. **While incomplete no payment is taken**: checkout reports `PAYMENTS_OFF`, the pay buttons are hidden, recording a payment gives 409 `SELLER_DETAILS_MISSING`, and payments cannot be switched on in the subscription page.
- **Customer details** (`BillingProfile`, `billing.manage`, Plan & billing → Billing details): legal name, optional GSTIN, address, state, PIN. Prefilled from the organisation's name and existing GSTIN. Tenant-isolated by row-level security; changes are audited and apply to invoices issued afterwards.
- **Invoice** (`Invoice`, append-only, one per payment): issued in the same transaction that applies a payment (online or recorded). Seller and buyer are copied in. Place of supply is the customer's state, or the seller's when unknown; the same state gives CGST + SGST (GST split in half, the odd paisa to SGST), another gives IGST. Lines carry the SAC; an upgrade is one line saying what the difference was for. Amounts are the payment's, so the invoice always equals what was charged. A payment that needs attention gets no invoice until it is sorted out.
- **Numbering** (`InvoiceSequence`, platform only): `PREFIX/YY-YY/00001`, at most 16 characters, financial year April–March in India's time zone. The year's row is locked and incremented in the payment's transaction, so a rolled-back payment uses no number and there are no gaps. The prefix is fixed per year when its first invoice is issued.
- **Late invoices**: `POST /platform/tenants/:id/invoices/issue` (`payments.record`) issues, dated today, invoices for applied payments that have none.
- **Pages**: `/settings/billing/invoice?id=` for customers and `/platform/organisations/invoice?org=&id=` for admins, printable on A4 with the amount in words.
- Migration `20270101132015_invoices`; rollback `packages/database/sql/rollback/20270101132015_invoices.sql` refuses once any invoice exists.

Not included yet: credit notes and refunds, e-invoicing (IRN) for customers above the turnover threshold, emailing invoices, and discounts.

### Sprint 7: refunds and credit notes (in progress)

Decisions (2027-01-01): admins only (no customer self-service); the admin chooses per refund whether the plan paid for ends; online payments are refunded through Cashfree; credit notes have their own per-year series.

- **Permission** `payments.refund` ("Refund payments"), separate from `payments.record`, and can be limited to some organisations.
- **Refund** (`Refund`): amount with GST (at least ₹1, at most what is left of the payment), split into net and GST in the payment's proportion; reason (printed on the credit note); whether the plan ends; for recorded payments, the bank reference of the money paid back. The database itself refuses a refund of an unpaid payment, of another organisation's payment, or over the amount left (the payment row is locked while checking, so two at once cannot both pass). Amounts never change; status moves once, from PENDING to SUCCEEDED or FAILED. Only the platform writes refunds; organisations can read their own.
- **Online payments**: `POST /orders/{order_id}/refunds` at Cashfree with our `refund_id` (`zr_…`) and the refund row's id as idempotency key, then read back with `GET /orders/{order_id}/refunds/{refund_id}`. `SUCCESS` completes it; `CANCELLED` or `REJECTED` fails it; anything else stays pending. A clear refusal (400–404) fails it at once; an outage leaves it pending. It is settled by `REFUND_STATUS_WEBHOOK` (signed like payment webhooks; the refund is always read back from Cashfree's API, never taken from the webhook), by the sweep (pending ones older than 5 minutes; one that never reached Cashfree is sent again after 10 minutes with the same idempotency key) or by "Check status" in the admin console.
- **Recorded payments**: refunded outside the app; recording it completes the refund at once.
- **When the money is returned**: a credit note is issued against the payment's invoice (same seller, buyer, place of supply and tax split; CGST + SGST or IGST on the refunded GST), and, when chosen, the subscription paid for is cancelled now (core modules stay, data is kept). A pending refund changes nothing until it succeeds.
- **Credit notes** (`CreditNote`, append-only): own series `PREFIX/YY-YY/00001` per financial year (`CreditNoteSequence`, locked, no gaps). The prefix is a new optional seller setting; by default the invoice prefix plus CN (ZC → ZCCN), and it must differ from the invoice prefix. A payment without an invoice gets no credit note.
- **Screens**: admins refund from the organisation's payments (Refund, the refunds under each payment with status, credit note link and Check status); customers see credit notes in their invoice list (as a minus amount, with the invoice they reduce) and print them like invoices.
- Migration `20270101135128_refunds`; rollback `packages/database/sql/rollback/20270101135128_refunds.sql` refuses once any refund exists.

Not included yet: customer refund requests, refunds of upgrades' difference back to the previous plan, emailing credit notes, and Cashfree's cancel-refund call.
