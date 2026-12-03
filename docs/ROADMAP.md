# Roadmap, Acceptance Criteria, and Risk Register

**Development status (2026-12-02):** Phase 1 implementation has started. The repository has a pnpm monorepo, Next.js and NestJS applications, Prisma/PostgreSQL wiring, registration and email verification, opaque sessions, tenant guards, and initial customer/lead/task/dashboard flows. Dependency installation and runtime validation are pending because the package registry is unavailable in the current workspace. See [DEVELOPMENT.md](DEVELOPMENT.md) for details and remaining work.

## Six-month plan (indicative)

| Month | Milestone | Exit evidence |
|---|---|---|
| 1 | Foundation: repo, auth, tenant model, organisation, branches, team | onboarding succeeds; permission model reviewed; migration/deploy path exists |
| 2 | Core CRM: customer, import, tags, consent, search | tenant-safe CRUD; import preview/errors; audit and consent history |
| 3 | Leads and follow-ups | configurable stages, assignment history, task reminders, conversion reports |
| 4 | Pilot hardening and UX | 5–10 pilot workflows observed; defects prioritized; restore and access review |
| 5 | Official messaging integration discovery/build | Meta app review path, OAuth/webhooks, deduplication, token lifecycle, consent gate verified |
| 6 | Campaign MVP / commercial readiness | provider-grounded reporting, opt-out, metering, billing decision, security and legal review |

This assumes a small experienced product team; actual dates depend on staffing, Meta approval timelines, pilot feedback, and operational readiness. Build only after reviewing these documents and confirming MVP decisions.

## MVP acceptance criteria

1. A user in tenant A cannot read, modify, export, or infer tenant B records through API, search, import, IDs, background tasks, or reports.
2. Every write checks the user's active membership and permission in the target organisation.
3. Staff can create/search customers and leads, assign owners, move leads through stages, and inspect history.
4. Follow-up tasks support due date, assignee, status, reminder, and overdue filtering.
5. Marketing eligibility requires current purpose/channel consent; withdrawal blocks send eligibility immediately.
6. CSV import is previewed, validated, deduplicated within tenant, and produces row-level results.
7. Exports and sensitive actions are authorized and audited.
8. No clinical-record workflow or unsupported provider integration is represented as available.
9. Product metrics distinguish recorded conversion from estimated attribution and show cohort definition.
10. Backup restore and deletion/export workflow have documented evidence before production launch.

## Risk register

| Risk | Likelihood / impact | Mitigation / owner |
|---|---|---|
| Meta app review or API policy changes delay messaging | High / High | CRM pilot is useful without integrations; begin app review early; isolate adapters; Product |
| Clinics enter sensitive clinical information in notes | Medium / High | Minimize free text, warn users, moderate limits, delete/correct process; Product/Privacy |
| Cross-tenant data exposure | Medium / Critical | tenant context required, composite FKs, RLS, negative tests, security review; Engineering |
| Consent evidence incomplete or withdrawn contacts targeted | Medium / Critical | append-only consent events, send-time eligibility, suppression ledger; Product/Engineering |
| Proposed subscription prices fail to cover support/provider costs | High / High | pilot willingness-to-pay research, margin model, separately bill pass-through; Founder |
| AWS cost surprise from NAT, logs, or egress | Medium / Medium | budgets, usage alarms, log retention, monthly review; DevOps |
| Legal requirements staged/updated | Medium / High | counsel review at launch and periodic review; Privacy/Legal |
| Scope expands into clinic management/clinical records | High / High | enforce product boundary and reject unrelated workflows; Product |
| Single-region outage or mistaken deletion | Low / High | PITR, protected backups, restore drills, recovery objectives; DevOps |
| Email/phone duplicates complicate identity | Medium / Medium | normalized fields, tenant-local duplicate candidates, explicit merge flow; Product |

## Third-party dependency assessment

| Dependency | Role | Dependency risk / control |
|---|---|---|
| AWS | Hosting, storage, queue, database | Region/cost/outage dependence; Terraform, backups, exportable data |
| Meta | WhatsApp/Instagram/Facebook messaging and leads | Permission and policy changes; official APIs only, adapter boundary, no fake fallback |
| Email provider | Verification and notifications | Delivery/reputation dependence; provider abstraction, bounce monitoring |
| Razorpay or equivalent | Indian subscription payments | Commercial and webhook dependency; defer provider choice until pricing validation |
| Sentry or equivalent | Error monitoring | Operational vendor; avoid customer content/PII in telemetry |
| npm ecosystem | Runtime libraries | Supply-chain risk; lockfile, scanning, pinned supported versions |

## Cost and effort estimate

The AWS pilot estimate is in [AWS.md](AWS.md). A 6-month MVP typically requires a compact cross-functional team (product/design, 2–3 engineers, QA/ops capacity, and legal/privacy review), but cost depends on location, hiring model, and integration scope. Do not treat a single salary estimate as reliable without a staffing and vendor decision. WhatsApp/SMS/email provider charges are variable and should be passed through or metered separately.
