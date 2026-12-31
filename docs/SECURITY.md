# Security and privacy

What is implemented, verified against the code (review of 7 December 2026, Phase 1D), and what is
still open. This is not a compliance certification or legal opinion. Related:
[DATABASE_ROLES.md](DATABASE_ROLES.md) · [SECURITY_KEYS.md](SECURITY_KEYS.md) ·
[DATA_RETENTION.md](DATA_RETENTION.md) · [openapi.yaml](openapi.yaml)

## What is in place

### Tenant isolation
- PostgreSQL row-level security (RLS), enabled **and forced**, on every table with an
  `organisationId`, plus `Organisation` and `Membership`. A query that forgets its filter still
  cannot read or write another organisation's rows.
- The API refuses to start in production unless every tenant table is protected. The runtime role
  must not be a superuser, have `BYPASSRLS`, own tables, or be able to change audit or consent rows.
  Cross-tenant work must run as the separate `zyva_system` login (`rowLevelSecurityProblems()`).
- Tests cover SELECT, INSERT, UPDATE and DELETE against another tenant, table by table. They also
  cover raw SQL, interactive transactions, concurrent requests, API-key and public-form paths.

### Onboarding and business templates
- Onboarding sessions are visible only to their owner (row-level security on `app.user_id`).
- A platform admin who has switched into an organisation cannot use the onboarding routes.
- Creating an organisation:
  - needs a verified account and an explicit confirmation;
  - is rate limited (10 per minute per client);
  - is capped per owner (`ONBOARDING_MAX_OWNED_ORGANISATIONS`, default 10);
  - closes when sign-ups are closed (`registration.open`);
  - happens in one transaction that a repeated or concurrent request cannot duplicate.
- Switched-off modules are refused by the server, not only hidden. Only `settings.manage` can
  switch modules or approve workflow presets.
- Template workflows are created inactive and run only after approval. Their presets can't name
  people or send messages.
- AI agent presets always forbid these actions:
  - clinical advice, diagnosis and prescribing
  - sending without approval
  - deleting records
  - changing consent

  An agent that drafts or suggests anything must require approval. AI agents aren't built yet,
  so presets are stored as unavailable and cannot be switched on.
- Catalogue and template changes need the platform permission `templates.manage`. Published
  template versions are frozen in the database.

### Accounts and sessions
- Passwords: Argon2id, 12–128 characters. Login takes the same time whether or not the email exists.
- Sessions: 32-byte random tokens, stored as SHA-256 hashes. The cookie is `httpOnly`,
  `SameSite=Lax`, `Secure` in production, and lasts 14 days. Users can list their sessions and sign
  out of any one or all others. A password change or reset ends the other sessions.
- Lockout: 5 consecutive failures (password or second-factor code) lock sign-in for 1 minute, then
  2, 4 … 30 minutes, even with the right password. Per-IP limits apply as well.
- MFA (TOTP + 10 one-time recovery codes):
  - Each challenge allows 5 codes in total, claimed atomically, and gives one session.
  - Codes cannot be replayed (last-used time step).
  - Turning MFA on or off ends other sessions. Turning it off needs the password and a code.
- Email verification, password reset and invitation tokens are single use, expire, and are stored
  hashed. Reset and resend never reveal whether an account exists.
- Invitations: an account whose email was never verified (possibly pre-registered by someone else)
  is claimed on acceptance. The invitee sets the password, and that account's sessions, MFA and
  tokens are removed.

### Authorisation (RBAC)
- Built-in roles plus custom roles with a permission list. `TenantGuard` checks every
  organisation route. Writes need `records.write` unless the route names a stricter permission.
  Inviting or changing a member cannot grant more than the caller holds. Custom roles are owner-only.
- **Decision: every active member can read all customers and leads of their organisation.** That is
  how a clinic front desk works. Per-branch or per-assignee read restriction would be a product
  change. It is recorded here as accepted, to revisit if larger organisations need it.

### API keys and webhooks
- API keys look like `zk_<prefix>_<secret>`. They are shown once, stored as SHA-256 hashes, scoped
  (`leads:read`, `leads:write`, `customers:read`) and revocable. Last use is recorded.
- Inbound Meta webhooks:
  - The HMAC-SHA256 signature over the raw body is checked in constant time, and so is the verify
    token.
  - The payload is validated with zod.
  - Each event is applied in one transaction together with its de-duplication row. A failed STOP
    opt-out is therefore applied in full when Meta retries, and never twice.
  - Delivery statuses only move forward.
- Outbound webhooks:
  - Each payload is signed `t=<unix>,v1=HMAC(secret, "<t>.<body>")`.
  - HTTPS only, with no redirects and a 5-second limit.
  - **The destination address is checked when the connection is made**, through the socket's DNS
    lookup. DNS rebinding cannot reach internal addresses.
  - The block list covers every non-public IPv4 range and the IPv6 forms that embed IPv4: mapped,
    compatible, NAT64, 6to4, Teredo, link-local, unique-local and multicast.

### Web request protections
- **CSRF:** `SameSite=Lax` cookies, and the API refuses any request whose `Origin` is not the
  configured web origin. CORS allows only that origin, with credentials. In production the API refuses to start
  unless `WEB_ORIGIN` is an https origin on your own domain (`webOriginProblem()`).
- **XSS:** React escapes output. There is no `dangerouslySetInnerHTML`. Links that users supply (the
  privacy notice) must be `https://`. Content-Security-Policy and the other headers are listed below;
  the CSP cannot forbid inline scripts in a static export.
- **SQL injection:** queries go through Prisma or tagged-template `$queryRaw` with bound
  parameters. There is no string-built SQL in the API (`$queryRawUnsafe` appears only in tests).
- **CSV injection:** export cells beginning with `= + - @`, tab or CR are prefixed with `'`.
- **Rate limits:** one global limiter on every route (default 600/min per client IP), with lower
  limits on sign-in (5/min), registration, reset, MFA, invitations, the public form (8/min), AI
  insights (5/min) and the public API (120/min). The client IP comes from `TRUSTED_PROXY_HOPS` or
  `CLIENT_IP_HEADER`. A spoofed `X-Forwarded-For` does not change it (tested). Storage is in
  memory, per API process (see open items).
- **Request size:** JSON bodies up to 3 MB (CSV import). The public form takes 16 KB at most, and
  the limit is checked before parsing.
- **Uploads:** there are no file uploads. CSV imports arrive as JSON text and are parsed in memory.
- **Validation:** every request body and query is parsed with zod. Unknown or invalid input is
  refused with 400.

### Secrets and data protection
- MFA secrets, webhook signing secrets and channel credentials are encrypted with AES-256-GCM under
  `ENCRYPTION_KEY`. There is one HKDF-derived key per purpose, and each value carries its key id, so
  keys can be rotated (`pnpm secrets:reencrypt`). The API does not start in production without the
  key. In AWS it is injected from Secrets Manager. See [SECURITY_KEYS.md](SECURITY_KEYS.md).
- Audit and consent records are append-only, enforced by a database trigger and revoked privileges.
  Customer merges link records instead of moving consent rows.
- The public form names the clinic, states the purpose and links its privacy notice. An optional,
  unticked box records consent with the notice version and form wording.
- AI insights send aggregates only, with team members anonymised. Each organisation gets
  `AI_INSIGHTS_DAILY_LIMIT` requests per day (default 20).

### Background jobs
- Jobs are written to the `OutboxJob` table, which has row-level security like every tenant table.
  Account-email jobs have no organisation: any context may add one, but only the worker's system
  context can read it.
- The worker takes a job's type, organisation and payload from that row, never from the SQS
  message, and runs it inside the job's organisation. A forged queue message cannot choose a tenant
  or an action (tested).
- One-time tokens in email jobs are encrypted (purpose `job-token`). Consent is checked again when
  each message is sent. See [WORKER.md](WORKER.md).

### Logging
- Production logs are JSON lines with a request id (`X-Request-Id`). Passwords, tokens, cookies,
  API keys, emails and phone numbers are removed before a line is written, including inside error
  messages and stack traces (tested). Request bodies and headers are never logged. See
  [CONTAINER.md](CONTAINER.md#logging).

### Audit coverage
Audited events:
- **Sign-in and account:** sign-in, lockout, password change and reset, MFA on/off, session
  revocation.
- **Team:** invitations and their acceptance, membership and role changes.
- **Customers and records:** creating customers and leads, merges, imports, exports (written before
  streaming; an interrupted download is also recorded), deletes, consent grants and withdrawals.
- **Integrations and messaging:** settings, automations, API keys and webhooks, messages and
  campaigns, AI insight requests.
- **Onboarding and modules:** organisation created from a template; module switched on, off or
  requested; workflow preset approved or set aside.
- **Template administration (platform audit):** industries, business types, sizes, modules,
  templates, and versions created, edited, published or deleted.
- **Admin team (platform audit):** admins invited, added, promoted, demoted, changed (role,
  organisations, end date), suspended, reactivated and removed; invitations withdrawn and accepted.

Metadata holds field names and counts, never customer content.

## Admin team access

- **Who decides.** Super admins can do everything. An admin with `admins.manage` can invite and
  change admins who are not super admins, but only with roles whose permissions they hold
  themselves, and never an admin who has permissions they lack. Nobody can change their own
  admin access. Creating super admins and editing roles stay with super admins: a role edit
  changes everyone holding it, the editor included.
- **Limited admins.** An admin can be limited to some organisations (`PlatformAdminScope`). They
  then keep only the organisation and user permissions of their role. Organisations and users
  outside the scope answer 404, lists leave them out, and the overview drops platform-wide
  figures. Platform admins' own accounts are never inside a scope. Changing an admin's access
  ends the organisation workspaces they have open.
- **Temporary admins.** `PlatformAdmin.accessExpiresAt` ends access at that time: sign-in and
  every request check it. Super admins can't be limited or temporary (a database CHECK as well).
- **Invitations.** Sent only to the admin email domain. The link is single-use, lasts 7 days and
  is stored as a hash; inviting the same address again replaces the earlier link. Accepting
  proves the address. An existing account must also give its password, and a new account is
  created already verified. Two-step verification is set up at the first admin sign-in. Access is
  checked again on acceptance: if the sender has since lost the rights, or the role or
  organisations are gone, the link no longer works. The email job is skipped when the link is no
  longer valid.
- **Tables.** `PlatformAdminScope` and `PlatformAdminInvitation` have forced row-level security
  with the `platform_only` policy. No tenant context can read or write them, even for its own
  organisation. The startup self-check covers both.

## Review findings (Phase 1D)

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | Invitation acceptance kept a pre-registered unverified account's password | High | **Fixed** (1B-i) |
| 2 | Outbound webhook SSRF: DNS checked before connecting (rebinding); `::ffff:7f00:1` and several ranges treated as public | High | **Fixed** (1B-ii) |
| 3 | WhatsApp STOP opt-out lost if processing failed after de-duplication | High | **Fixed** (1B-ii) |
| 4 | Runtime role could switch RLS off for itself (`app.rls_bypass` session setting) | High | **Fixed** with role separation (1A); in effect once `roles.sql` runs in production |
| 5 | Audit and consent rows could be updated or deleted; merges rewrote consent rows | High | **Fixed** (1A) |
| 6 | MFA attempt limit could be exceeded by parallel requests; no lockout; MFA off without the password | High | **Fixed** (1B-i) |
| 7 | Dependencies: 5 critical, 27 high (`next`, `fast-xml-parser`, `zod`, `postcss`, `sharp`, Prisma tooling) | Critical | **Fixed**: `next` 16.5.0, AWS SDK 3.1185.0, `zod` 4.6.7, overrides for transitive packages; `pnpm audit --prod` reports none |
| 8 | Most routes had no rate limit; client IP taken from the first proxy hop | Medium | **Fixed** (1B-iii) |
| 9 | Export audited only after streaming; duplicate customers under concurrency; funnel loaded everything into memory | Medium | **Fixed** (1B-iii) |
| 10 | Secrets encrypted with a key derived from `SESSION_SECRET` | Medium | **Fixed** (1B-i) |
| 11 | Meta verify token compared with `!==` | Low | **Fixed** |
| 12 | Sessions have a 14-day absolute lifetime and no idle timeout | Medium | Open: add an idle limit (e.g. 12 h) using `lastSeenAt` |
| 13 | Rate-limit counters are per process | Medium | Open: fine for one API container; move to Redis/ElastiCache before running several |
| 14 | MFA is optional for owners and admins | Medium | Open: product decision; recommended before commercial launch |
| 15 | Bulk reads through list endpoints are rate limited (pages ≤ 100/200) but not audited individually | Low | **Accepted:** exports are audited, and auditing every page would flood the log. Revisit with per-user anomaly alerts (Phase 6 monitoring) |
| 16 | The lockout message reveals that an account exists | Low | Accepted: registration already reveals it (409) |
| 17 | API keys do not expire | Low | Open: add optional expiry |
| 18 | Inbound Meta webhooks have no timestamp freshness check | Low | Accepted: signature plus per-event de-duplication make replays harmless |
| 19 | Development shortcuts (email verification bypass, returned invite links) depend on `NODE_ENV=development` | Low | Accepted: production sets `NODE_ENV=production`. The Phase 3 container image fixes it |
| 20 | Web app security headers (CSP etc.) are not yet sent | Medium | Specified in Phase 2 ([DEPLOY_WEB.md](DEPLOY_WEB.md)); in effect once Phase 5 creates the CloudFront policies. `script-src` needs `'unsafe-inline'` (below) |

Also checked: the `@anthropic-ai/sdk` 1.17.0 parameters used by AI insights (`betas`, fallbacks,
`output_config`) typecheck against the pinned SDK (`pnpm --filter @zyva/api typecheck`, exit 0).

## Security headers for the web app (delivered by CloudFront)

The web app is a static export, so `next.config` headers do not apply. CloudFront response headers
policies send them; the full policies and their reasons are in [DEPLOY_WEB.md](DEPLOY_WEB.md#security-headers).
In short: a CSP with `frame-ancestors 'none'`, HSTS, `nosniff`, a strict referrer policy, a
permissions policy and `Cross-Origin-Opener-Policy`. Two decisions, both measured on the build in
Phase 2:
- `script-src` needs `'unsafe-inline'`. Every exported page carries inline Next.js page-data scripts
  (77 distinct ones), so `'self'` alone stops the app. Nonces need server rendering, and hashes
  change with every build and exceed the header size CloudFront accepts.
- The enquiry form (`/capture*`) gets `frame-ancestors https:` and no `X-Frame-Options`, because
  clinics embed it in an `<iframe>` on their own websites.

The API already sends Helmet's defaults.

## Still to do before launch

- [ ] Run `packages/database/sql/roles.sql` on the production database and confirm a clean start in
      strict mode.
- [ ] Idle session timeout (#12), shared rate-limit storage before scaling out (#13), MFA policy (#14).
- [ ] The retention purge job ([DATA_RETENTION.md](DATA_RETENTION.md)); breach response and
      incident playbook; subprocessor list.
- [ ] Image and secret scanning in CI; least-privilege IAM; encrypted, deletion-protected backups
      with a tested restore (Phases 3–6).
- [ ] Support access to a tenant needs a reason, an expiry and an audit event. Not built; there is
      no support access today.

## India legal and platform review

The Digital Personal Data Protection Act, 2023 and the Digital Personal Data Protection Rules,
2025 commence in stages. Gazette notifications published in November 2025 set different effective
dates, including provisions commencing 18 months after publication. Confirm with Indian counsel
which provisions apply at each launch date, and the organisation's role (Data Fiduciary or
Processor). Do not present this document as proof of compliance. See the
[MeitY Rules 2025 page](https://www.meity.gov.in/documents/act-and-policies/digital-personal-data-protection-rules-2025-gDOxUjMtQWa)
and the official
[Gazette commencement notification](https://www.meity.gov.in/static/uploads/2025/11/c56ceae6c383460ca69577428d36828b.pdf).

Before enabling messaging, review Meta's current rules on permissions, app review, opt-in,
templates, message windows and rates. For SMS, assess current TRAI DLT and consent requirements.
Have counsel review the privacy notice, terms, processor agreement, retention schedule and
healthcare marketing claims.
