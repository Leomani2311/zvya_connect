# Security and Privacy Checklist

This is a design checklist, not a compliance certification or legal opinion.

## Identity and authorization

- [ ] Argon2id or appropriately configured bcrypt password hashing; never store plaintext.
- [ ] Verified email, single-use expiring reset/invite tokens stored as hashes, session revocation, secure HttpOnly/SameSite cookies, CSRF controls.
- [ ] MFA for platform operators and organisation owners; evaluate mandatory MFA for all roles before commercial launch.
- [ ] Backend permission checks for each operation; deny by default; review role grants and deactivation behavior.
- [x] Tenant-scoped query APIs and composite foreign keys; RLS defense in depth; automated negative tenant-boundary checks (`pnpm test`, run in CI).
- [ ] Elevated support access requires reason, expiry, tenant notice policy, and immutable audit event.

## Data protection

- [ ] Minimize collection; exclude clinical data and sensitive free-text use.
- [ ] Encryption in transit and at rest with managed key controls; rotate secrets; keep provider tokens server-side and encrypted.
- [ ] Consent purpose/channel/source/time/evidence recorded; withdrawal blocks future marketing and propagates to campaigns.
- [ ] Define retention/deletion schedules for contacts, events, exports, backups, logs, and provider payloads.
- [ ] Data subject access/export/correction/deletion request process and tenant admin tooling.
- [ ] Document subprocessors, data flows, breach response, incident logging, and customer support escalation.
- [ ] Review cross-border transfers, data location, processor terms, and data processing agreements.

## Application and operations

- [ ] Validate and encode input/output; parameterized SQL; CSP/security headers; rate limits and abuse controls.
- [ ] Verify webhook signatures over raw bytes, enforce freshness/replay protection, deduplicate, and bound payload size.
- [ ] Upload allowlist, MIME inspection, malware scanning where appropriate, private storage, short-lived URLs.
- [ ] Dependency/image scanning, secret scanning, least-privilege IAM, isolated environments, patch cadence.
- [ ] Audit authentication, membership/role changes, exports, deletes, integration changes, campaign sends, and support access.
- [ ] Backups encrypted, protected from deletion, monitored, and restoration tested.
- [ ] Incident response and breach notification playbook reviewed with counsel and service providers.

## India legal and platform review

The Digital Personal Data Protection Act, 2023 and Digital Personal Data Protection Rules, 2025 have staged commencement; Gazette notifications published in November 2025 specify different effective dates, including provisions commencing 18 months after publication. Confirm which provisions apply at each launch date and the organisation's role (Data Fiduciary/Processor) with Indian counsel. Do not present this checklist as proof of compliance. See the [MeitY Rules 2025 page](https://www.meity.gov.in/documents/act-and-policies/digital-personal-data-protection-rules-2025-gDOxUjMtQWa) and official [Gazette commencement notification](https://www.meity.gov.in/static/uploads/2025/11/c56ceae6c383460ca69577428d36828b.pdf).

Before enabling messaging, review current official Meta permissions, app review, opt-in, template, message-window, and rate rules. If SMS is added, assess current TRAI DLT/consent requirements. Obtain counsel review of privacy notice, terms, processor agreement, retention schedule, and healthcare marketing claims.
