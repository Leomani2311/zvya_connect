# UI/UX Screen Inventory and Navigation

## Main navigation

1. Overview
2. Leads
3. Customers
4. Follow-ups
5. Inbox (shown only when an official channel is connected)
6. Campaigns (shown when enabled and channel setup is complete)
7. Reports
8. Team and branches
9. Settings: organisation, integrations, plan, privacy/data

Platform administration lives on a separate host/app and requires a platform operator identity; tenant admins never see its routes.

## MVP screen inventory

| Screen | Primary actions and states |
|---|---|
| Sign in / verify / reset | Validation, pending email, failure and success states |
| Organisation onboarding | Business profile, first branch, timezone, invite team |
| Overview | Lead totals, stage distribution, due/overdue tasks, acquisition trend, empty state |
| Leads | Search/filter, table or board, stage changes, assignment, import, create |
| Lead detail | Contact and source, timeline, owner, stage, priority, add follow-up, convert/lost |
| Customers | Search/filter, consent badge, tags, branch/owner, import/export |
| Customer profile | Minimal contact data, consent timeline, related leads/tasks, internal non-clinical notes |
| Follow-ups | Today/upcoming/overdue/completed, reassign, complete, reschedule |
| Team | Invite, role assignment, deactivate, last login (permission-gated) |
| Branches | Create/edit/deactivate, branch access rules |
| Reports | Date range, source/stage/team breakdown, CSV export, attribution definitions |
| Settings | Organisation, profile, privacy/export/delete requests, security/session settings |

## Interaction rules

- Every screen has loading, error, empty, and permission-denied states.
- Dangerous actions require a clear explanation and confirmation, with audit recording.
- Consistent quick-create flow for customer/lead/task; keyboard-accessible dialogs and menus.
- Customer and lead forms visibly state “Do not enter medical or treatment information.”
- Consent is shown with source and timestamp; no consent is inferred from a phone number or prior enquiry.
- Campaign and inbox controls are unavailable until integrations are genuinely connected and validated.
- Responsive layouts prioritize lead lookup and task completion on narrow screens.

## Visual system

Use a restrained navy/teal/white palette, neutral surfaces, clear semantic colors, and accessible contrast. Use a modern sans-serif, 4/8 px spacing rhythm, clear focus rings, and shared design tokens. Favor readable tables and concise summaries over dense analytics dashboards. Provide Indian locale defaults (Asia/Kolkata, INR, phone normalization) while storing timestamps in UTC.
