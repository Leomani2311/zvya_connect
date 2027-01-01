# Customer feedback after a close

Businesses ask customers "How did we do?" after something closes, hear back as a 1–5 star rating with an optional comment, and act on it:
- a low rating becomes a follow-up for the person who owned the work;
- a happy customer is invited to leave a Google review.

## Flow

1. **A close schedules a request.** Each business switches each close on or off and picks a delay in Settings → Customer feedback:

   | Close | Default | Default delay |
   | --- | --- | --- |
   | Lead won (moved to a won stage) | on | 1 day |
   | Appointment completed | on | 2 hours |
   | Follow-up marked done (linked to a customer) | off | 1 day |
   | Lead lost | off | 1 day |

   Leads lost as spam or duplicates are never asked. There is one request per lead and trigger, per appointment and per follow-up. Closing the same thing again doesn't ask again.
2. **Undoing a close drops an unsent request:** a lead reopened, an appointment no longer completed, or a follow-up reopened.
3. **The worker sends due requests.** Every 5 minutes, the worker's sweep (`sendDueFeedback`, in `pnpm worker`) checks again that:
   - the close still stands;
   - feedback is still on;
   - the customer wasn't asked within the cooldown (default 30 days);
   - they have an email address and haven't opted out;
   - email sending is set up.

   If any check fails, the request is marked **SKIPPED** with the reason. Otherwise the business's feedback email is queued like any other message.
4. **The link.** The email's `{{feedback_link}}` opens `/feedback?id=…&t=…`.
   - The token is random. Only its SHA-256 hash stays on the request.
   - The token is sealed (`encryptSecret("feedback-token")`) only until the email is sent, then cleared.
   - The stored copy of the message shows `[feedback link]` instead of the live link.
   - Links work for 30 days. Each can be answered once.
5. **Answers.**
   - A rating at or below the business's threshold (default 3) creates a follow-up, due in 4 hours, for whoever owned the lead, appointment or follow-up.
   - A 4 or 5 star rating shows the Google review link, if one is set.
   - New answers from the last 7 days appear in the notification bell, and low ones count as alerts.
   - Answers are listed in Settings → Customer feedback and summarised in Reports.

## The template

The starter **How did we do?** (SERVICE email, key `feedback_request`) can be added and published with one click. It is offered with every business template's starters.

Any published email template containing `{{feedback_link}}` can be chosen. Such a template can't be sent by hand or in a campaign, because the link only exists for a real request.

## Rules

- **Feature key:** `customerFeedback`. When it's off:
  - nothing is scheduled;
  - due requests are skipped;
  - existing links stop working.
- **Permissions:**
  - settings need `settings.manage`;
  - any member can read answers.
- **Consent:** the request is a SERVICE message. It goes to customers who haven't withdrawn email consent; marketing consent isn't needed.
- **Tables:** `FeedbackSettings` and `FeedbackRequest`, both with row-level security.
- **Rollback:** `packages/database/sql/rollback/20270102090000_customer_feedback.sql`.
- **WhatsApp:** not yet. A WhatsApp template needs Meta's approval first.
- **Tests:** `apps/api/test/feedback.test.ts`.
