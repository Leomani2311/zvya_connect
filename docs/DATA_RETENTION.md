# Data retention and data-subject requests

This policy covers the personal data Zyva Connect holds for each organisation (clinic). Each
organisation is the **data fiduciary** for its customers' data; Zyva Connect processes it on the
organisation's behalf. Periods below are the defaults; an organisation's own legal advice
(India's DPDP Act 2023, sector rules for health providers) takes precedence. Review this yearly.

> **Status:** the periods are policy. The automated purge job is **not built yet**. It is planned
> as a scheduled task in the worker (Phase 4). Until then, purges are run manually as described
> under "How a purge runs".

## What is kept, and for how long

| Data | Where | Kept for | Then |
|---|---|---|---|
| Customer profile (name, phone, email, city, custom fields) | `Customer` | While the organisation has any activity with the person (lead, appointment, message, task) in the last **3 years** | Anonymised: name becomes "Erased customer", contact fields and custom fields cleared |
| Soft-deleted and merged customers | `Customer.deletedAt` | **30 days** after deletion or merge | Anonymised as above. Merged rows keep only `mergedIntoId` |
| Leads, lead history, follow-ups, appointments | `Lead`, `LeadEvent`, `FollowUpTask`, `Appointment` | **3 years** after the last change | Deleted (aggregates in reports are recomputed from what remains) |
| Message content | `Message.body`, `toAddress` | **1 year** | Body and address cleared; status, channel and date kept for 3 years for delivery statistics |
| Consent records | `ConsentRecord` (append-only) | Life of the customer record **plus 3 years** | Deleted with the anonymised customer. These are the evidence that marketing was permitted or withdrawn |
| Audit log | `AuditLog` (append-only) | **3 years** | Deleted. Contains no customer content by design (field names and counts only) |
| Provider event de-duplication | `IntegrationEvent` | **90 days** | Deleted |
| Sessions, sign-in challenges, verification and reset tokens | `Session`, `MfaChallenge`, `VerificationToken`, `PasswordResetToken` | Until expiry (14 days, 5 minutes, 24 hours, 1 hour) | Deleted |
| Staff accounts | `User`, `Membership` | While the person is a member of any organisation | Account deleted on request. Audit entries keep the action with `actorUserId` set to empty |
| CSV exports | Not stored by Zyva Connect | — | The organisation is responsible for downloaded files |
| Database backups (RDS) | AWS | **35 days** (rolling) | Expire automatically. Restores are re-purged before use |

Never store health details in free-text fields. The public enquiry form tells people not to include
them.

## How a purge runs

Purges run as the **table owner** role, because only it can lift the append-only rule on audit and
consent records (see [DATABASE_ROLES.md](DATABASE_ROLES.md)):

```ts
await runAsSystem(() => prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SET LOCAL ROLE zyva_system`; // with role separation on, to see every tenant
  await withAppendOnlyLifted(tx, async () => {
    // delete or anonymise rows past their period, in batches
  });
}));
```

Each purge writes one audit entry per organisation: what was removed and how many rows (never the
content). The rule is lifted only inside that transaction. No other session sees it lifted.

## Data-subject requests (DPDP Act: access, correction, erasure, withdrawal, grievance)

Requests reach the organisation, which acts in Zyva Connect. Zyva Connect support helps if asked.
Respond within **30 days**. Record each request and its outcome (the audit log records the actions).

| Request | How it is done |
|---|---|
| **Access**: "what do you hold about me?" | Open the customer profile. It shows details, leads, appointments, consent history and messages. Export it or print it for the person. Check the identity of the requester first (reply to the phone or email on file). |
| **Correction** | Edit the customer profile. The change is audited. |
| **Withdraw consent** | Record a `WITHDRAWN` consent on the profile (or the person replies STOP on WhatsApp, which records it automatically). Never edit or delete the earlier `GRANTED` row. |
| **Erasure** | Anonymise the customer now, rather than waiting for the retention period. Keep the consent rows: they prove what was permitted and when consent was withdrawn, and the law allows keeping them for that purpose. Leads and appointments are deleted. |
| **Nominee** (DPDP s.14) | Note the nominee on the profile. Act on a verified request from them as from the person. |
| **Grievance** | Each organisation names a grievance contact in its privacy notice. The notice link is set in Organisation settings and shown on the enquiry form. |

## Consent given on the public enquiry form

- The form shows the organisation's name, what the details are used for (replying to the enquiry),
  and a link to its privacy notice (Organisation settings → privacy notice link and version).
- Sending an enquiry is not consent to marketing. An **optional, unticked** box asks for permission to
  send offers and reminders. When ticked, one `GRANTED` consent row is recorded for each channel the
  person gave details for (email; WhatsApp and SMS for a phone number), with:
  - `source` = "Website enquiry form"
  - `policyVersion` = the organisation's privacy notice version at that moment
  - `evidenceRef` = the form wording version (`capture-consent-v1`), the lead id, and the notice link.
- Changing the form wording requires a new `CAPTURE_CONSENT_VERSION`
  (`apps/api/src/modules/crm/crm.service.ts`). Keep a copy of every version's text in this file:

### `capture-consent-v1`

> I would also like to receive offers and reminders from {organisation} by WhatsApp, SMS or email at
> the details above. I can stop at any time by replying STOP.
