# Message templates and the template editor (Sprint T1)

Settings → Templates lists every template by channel. The editor (`/settings/templates/edit?id=`) holds the content on the left and a live preview on the right.

## Channels

| Channel | What ZyvaConnect does |
| --- | --- |
| WhatsApp, Email, SMS | Sends it, after the consent check, one at a time or in a campaign |
| LinkedIn | Fills it in for a customer; a person copies and sends it on LinkedIn |
| Call script | Fills it in for a customer; a person reads it on the call |

- **LinkedIn is never automated:** its terms forbid automated messaging.
- **"Marketing campaigns"** are not a separate channel. A published WhatsApp, email or SMS template with purpose Marketing is what a campaign sends.
- **Channel types:** `MessageTemplate.channel` is a new `TemplateChannel` type (`WHATSAPP`, `EMAIL`, `SMS`, `LINKEDIN`, `CALL`). Consent channels (`ConsentChannel`) are unchanged.
- **Server refusals:** sending, campaign start and campaign preview refuse LinkedIn and call templates with 400 `TEMPLATE_NOT_SENDABLE`.

## What a template holds

- **Basics:** name, channel and purpose (Marketing needs opt-in; Service, e.g. reminders).
- **Stage** (optional): Introduction, Icebreaker, Follow-up or Closing.
- **Subject:** email only.
- **Body:** up to 4,000 characters.
- **Formatting** (`richText`): email only, off by default.
- **AI instructions** (up to 1,000 characters): used by "Draft with AI" now, and by the AI agents later (sprint A1).
- **Product** (optional): the Company knowledge product that `{{product_name}}` names.
- **For WhatsApp and SMS:** the provider's approved template name or ID, and the language.

## Placeholders

| Placeholder | Value | When it's missing |
| --- | --- | --- |
| `{{first_name}}`, `{{customer_name}}` (`{{full_name}}`) | Customer's name | — |
| `{{company_name}}` | `Customer.companyName`, new: customer form, profile, CSV import ("Company"), export (last column) | Customer is skipped: BLOCKED, "No company name for this customer" |
| `{{appointment_date}}` | Customer's next scheduled or confirmed appointment, in the branch's time zone (else the organisation's), e.g. "Tue, 4 Mar, 4:00 pm" | BLOCKED, "No upcoming appointment for this customer" |
| `{{business_name}}`, `{{booking_link}}`, `{{website}}`, `{{phone}}` | Published Company knowledge | Refused: 400 `KNOWLEDGE_MISSING` |
| `{{product_name}}` | Name of the template's product in published Company knowledge | Saving without a product: 400 `TEMPLATE_INVALID`. Sending when the product isn't published: 400 `KNOWLEDGE_MISSING` |

No message is ever sent with a blank where a value should be. The campaign audience preview counts the customers who would be skipped, grouped by reason.

## Draft and published

- **New templates from the editor** start as `DRAFT`. A draft:
  - can't be sent (400 `TEMPLATE_NOT_PUBLISHED`);
  - is hidden from the send and campaign pickers (`GET …/messaging/templates?sendable=true`);
  - is edited in place.
- **`POST /messaging/templates` still publishes at once** unless `publish: false` is passed, as it did before the editor. Starter templates are added published.
- **Edits to a published template** go to `draft` (JSON). Customers and campaigns keep getting the published columns until someone publishes.
  - The channel is fixed once published, since WhatsApp and SMS text is tied to the provider's approval. Refusals use 400 `TEMPLATE_CHANNEL_LOCKED`; duplicate the template to use another channel.
- **Publishing** (`POST …/:id/publish { basedOn }`):
  - copies the content to the columns and moves `publishedVersion` on;
  - checks what sending needs (the approved provider template for WhatsApp and SMS).
  - It is refused with:
    - 409 `TEMPLATE_IN_USE` while a campaign with the template is still sending, so one campaign never mixes two versions;
    - 409 `TEMPLATE_PUBLISHED` when there is nothing new.
- **Discarding** (`POST …/:id/discard`) drops the unpublished edits.
- **Concurrency:** every change carries `basedOn`, the template's `revision`. A stale one gets 409 `TEMPLATE_CHANGED`.
- **Duplicate** (`POST …/:id/duplicate`) makes a draft named "Copy of …" (then "Copy of … (2)" and so on). It copies what the editor shows, unpublished edits included.
- **Delete** archives the template, because messages and campaigns still refer to it. It renames it "… (deleted abcd1234)" so the name can be used again. Archiving is audited now; before, it wasn't.
- **Audit entries:** `template.created`, `template.updated`, `template.published` (with version), `template.draft_discarded`, `template.duplicated` and `template.archived`.

## Email formatting

With formatting on, the body is a small markdown subset written with the toolbar:
- `**bold**` and `_italic_`;
- `[text](https://…)`;
- lines starting `- ` as a list;
- blank lines between paragraphs.

At send time, the text is HTML-escaped first, then the marks are turned into tags (`templates.ts` `emailHtml`). So neither a template nor a customer's name can add markup, and only http(s) links become links. Underscores inside links and URLs are left alone.

The email goes out with an HTML part and a plain-text part (the marks removed, links written as "text (url)"). `Message.body` keeps the plain text.

Templates without formatting, including every template that existed before, send exactly as before. WhatsApp uses its own `*bold*` and `_italic_`, which are shown in the preview and sent as written.

## Preview

`POST …/messaging/templates/preview` fills the content being edited for a sample customer ("Asha Rao", "Rao Traders", an appointment in two days), or for a real customer of the organisation (`customerId`). It returns:
- `subject`, `text`, and `html` (rich email);
- `missing`: reasons a value is absent;
- `copyOnly`: true for LinkedIn and call scripts.

Placeholders without a value stay visible as `{{…}}`. Nothing is sent or saved.

Any member may preview, because it shows only what they can already read; the customer page uses it to fill LinkedIn messages and call scripts for copying. Editing, publishing, duplicating and deleting need `campaigns.manage`. Another organisation's template or customer ids get 404 through your own routes (403 on theirs).

## AI drafts

"Draft with AI" in the editor sends:
- the channel, purpose and stage;
- the template's AI instructions;
- the chosen product.

The model still gets only published Company knowledge, never customer data. LinkedIn drafts are limited to 1,500 characters and call scripts to 3,000. A draft using `{{product_name}}` without a product is refused (`DRAFT_UNUSABLE`). A product that isn't published is refused before the model is called, so it doesn't count against the daily limit.

## Migration and rollback

Migration `20270101155015_template_editor`:
- casts `MessageTemplate.channel` to `TemplateChannel` in place, so existing values are kept;
- adds the new columns, with existing templates as `PUBLISHED` version 1, plain text;
- adds `Customer.companyName`;
- adds checks: draft/published consistency, formatting for email only, no provider template for LinkedIn or calls.

The rollback (`packages/database/sql/rollback/20270101155015_template_editor.sql`):
- refuses while LinkedIn or call templates exist;
- archives templates that were never published, since the older build would send them;
- drops unpublished edits, stages, AI instructions, products and company names.

Rich-text emails would then be sent as plain text with their marks showing.

## Not included yet

- A WYSIWYG editor: the toolbar writes marks, and the preview shows the result.
- Syncing WhatsApp templates from Meta, and inbound WhatsApp messages: there is no inbox yet.
- Version history browsing. Each `Message` keeps the exact text sent.
- Logging copied LinkedIn messages or calls as activity.
