# Zyva Connect — Product Requirements Document

**Status:** Draft for product review · **Market:** India · **Product:** ZyvaCare customer engagement SaaS

## Problem

Small and mid-sized healthcare providers receive enquiries across phone, WhatsApp, social media, ads, and referrals. Follow-up is fragmented and owners cannot reliably see source, assignment, consent, or conversion outcomes. Zyva Connect gives their marketing and front-desk teams one operational view without becoming a clinical system.

## Users and jobs

| User | Job to be done |
|---|---|
| Owner / organisation admin | Set up branches and staff, control access, see lead and campaign outcomes |
| Marketing manager | Track sources, segment consenting contacts, prepare and measure campaigns |
| Sales manager | Route leads, balance workload, inspect pipeline and overdue follow-ups |
| Support executive | Respond to enquiries, update status, record non-clinical notes, schedule follow-up |
| Analyst | Read reports and export permitted operational data |
| Zyva platform operator | Support tenants, manage plans and investigate platform health under audited access |

### Product direction: template-first organisations

Organisations are set up from business templates rather than a blank workspace:
- The owner picks an industry, business type and size. Zyva Connect then recommends modules,
  workflows, AI assistants, roles, pipeline stages and settings.
- Recommendations are proportionate to size: a micro clinic isn't pushed into campaigns.
- Everything stays adjustable afterwards.
- Healthcare clinics get a fully configured template. Every other business type starts from a
  general template until its own is published.
- Modules that aren't built (Payments, Customer Support, AI Agents) are shown as coming soon.
  Choosing them records demand without promising the feature.
- Templates are versioned. Improving a template helps new organisations without changing anyone
  already set up.

See [ONBOARDING.md](ONBOARDING.md).

## Product boundary

The system stores contact and marketing relationship data only. It must not solicit or persist diagnoses, treatment plans, consultation notes, prescriptions, dental charts, or billing/medical records. Free-text fields warn users against entering health details. If a user puts clinical data into a marketing note, the organisation needs a documented correction/deletion path.

## MVP scope (pilot)

1. Email/password sign-in, verification, password reset, sessions, invite flow.
2. Organisation onboarding, branches, users, role/permission checks, audit trail.
3. Customer directory, tags, source, owner, consent history, CSV import/export, duplicate review.
4. Lead pipeline with configurable stages, assignment, priority, history, conversion, and source.
5. Follow-up tasks with assignment, due dates, completion, overdue view, and reminders in-app/email.
6. Dashboard and date-filtered reports for lead volume, stage distribution, follow-ups, and attributable conversion.
7. Tenant export/deletion workflows and operational controls.

## Explicitly later / gated

- Official WhatsApp Cloud API, Meta Instagram Messaging and Facebook Lead Ads integrations, after business app review, webhook setup, policy and consent review.
- Campaign sending, approved templates, opt-out handling, provider event reconciliation and spend accounting.
- Workflow automation, subscription billing, super-admin console, advanced analytics, SMS/email campaigns, AI features.
- No unofficial WhatsApp Web access and no simulated integration state presented as connected.

## Outcomes and measures

- Activation: invited staff and first lead entered within 24 hours of onboarding.
- Follow-up execution: share of due tasks completed on time.
- Lead response operations: time from lead creation to first recorded contact (not a clinical response SLA).
- Conversion: converted leads / leads in selected cohort, with cohort and attribution definition shown.
- Retention: active pilot organisations and weekly active seats.
- Data quality: duplicate rate, missing source, and consent completeness.

## Product requirements

- Tenant membership is required for every organisation-scoped read and write.
- A role grants explicit actions; hiding a control in the UI is never authorization.
- Consent is recorded as immutable events including purpose, channel, source, timestamp, and evidence reference. Revocation is a new event, not a destructive update.
- Marketing eligibility is computed at send time from consent and channel opt-out; customer status alone never implies consent.
- Imports validate before commit, provide row-level error feedback, and require preview/confirmation.
- Data exports are permission-gated, tenant-scoped, audited, and expire after download.
- Every async or provider-reported status reflects a persisted event; do not claim delivery/read without provider confirmation.

## Non-functional targets for pilot

- 99.5% monthly availability target after launch, excluding announced maintenance and provider outages.
- API p95 under 500 ms for ordinary list/detail operations at pilot scale (excluding imports/exports).
- Tenant boundary tests cover all organisation-scoped repositories and endpoints before release.
- Backups with point-in-time recovery; quarterly restore rehearsal before commercial launch.
- Accessible keyboard operation and responsive desktop/tablet layouts; mobile supports quick lead/task actions.

## Assumptions and open decisions

- Start as a modular monolith; one primary application database in AWS Mumbai, subject to data residency and vendor review.
- Initial roles are Owner, Admin, Marketing Manager, Sales Manager, Support Executive, and Analyst. Platform operator access is separate and audited.
- The initial release is for adult business users and does not knowingly target children.
- Confirm pilot vertical, retention periods, whether customer records can be shared across branches, and whether clinic staff need phone-only login before implementation.
