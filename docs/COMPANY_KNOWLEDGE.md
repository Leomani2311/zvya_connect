# Company knowledge and AI-drafted templates

A business tells ZyvaConnect about itself once (Settings → Company knowledge). It is used in two places:

1. **Placeholders.** Templates may use `{{business_name}}`, `{{booking_link}}`, `{{website}}` and `{{phone}}` as well as `{{first_name}}` and `{{full_name}}`. `{{clinic_name}}` is kept as an older name for `{{business_name}}`, so existing templates still work.
2. **AI drafts.** Messaging → Templates → "Draft with AI" writes a template from the knowledge only.

It works for any kind of business and makes no industry assumptions.

## Data

`CompanyKnowledge` holds one row per organisation (migration `20270101141543_company_knowledge`, rollback in `packages/database/sql/rollback/`):

- **Fields:** display name, what the business does, its customers, offers, common questions, results and reviews, tone, words to avoid, website, booking link and phone.
- **Limits:** database checks cap the lists (30 offers, 30 questions, 20 results) and require links to start with http(s).
- **Access:** RLS `tenant_isolation`.
- **Saving:** every save carries `basedOn`, the version it was loaded from. If the row changed in the meantime, the save is refused with 409 `KNOWLEDGE_CHANGED`. Each save is audited as `knowledge.updated`, with counts only.

`MessageTemplate` gains two columns:

- `starterKey`: unique per organisation, so each starter is added only once.
- `aiDrafted`: set when a person saves a reviewed AI draft.

## Who can do what

| Action | Feature | Permission |
| --- | --- | --- |
| Read knowledge | `companyKnowledge` | member |
| Save knowledge | `companyKnowledge` | `settings.manage` |
| Draft with AI | `companyKnowledge` + `messaging` | `campaigns.manage` |
| Starter templates | `messaging` | `campaigns.manage` |

`companyKnowledge` is a registry feature. It is on by default and can be switched off per organisation like any other feature.

## Sending

A template that uses `{{booking_link}}`, `{{website}}` or `{{phone}}` can be saved at any time. It can only be sent once Company knowledge has that value:

- **Sending one message or starting a campaign:** refused with 400 `KNOWLEDGE_MISSING`.
- **Queued campaign messages:** if the value has been removed since the campaign started, each message fails with a readable reason.

No message is ever sent with an empty link.

## AI drafts

`POST /organisations/:id/messaging/templates/draft` takes `{ channel, purpose, goal }`.

**What the model sees.** The prompt contains the company knowledge and the request. It never contains customer data. Links are passed only as "has a booking link: yes/no", never the URLs themselves.

**The model call:**
- model `claude-opus-5-5`, with structured output;
- the system prompt forbids invented prices, offers, reviews and guarantees;
- it also forbids the words to avoid, advice, and pressure tactics.

**Checks before the draft is returned.** The server refuses (502 `DRAFT_UNUSABLE`) a draft that:
- uses unknown placeholders;
- uses placeholders with no value;
- contains `[blanks]`;
- is longer than the channel allows: email 2000, WhatsApp 900, SMS 300 characters.

**Nothing is saved.** The draft fills the template form, and a person edits and saves it. That save is marked `aiDrafted`.

**Daily cap.** `AI_DRAFTS_DAILY_LIMIT`, default 30 per organisation, resets at midnight UTC.
- Counted from `template.ai_drafted` audit entries, under an advisory lock.
- A value of 0 turns drafts off.
- There is also a throttle of 10 per minute.

**Errors.** A missing key or a provider error returns 503 with a plain message. It needs `ANTHROPIC_API_KEY`, the same key as AI insights.

## Starter templates

A business template version may list `messageTemplates` (key, name, channel, purpose, subject, body, language). They are validated like templates: known placeholders only, unique keys and names.

If a business template has none, a neutral set is used: enquiry thanks, follow-up, booking reminder and win-back.

- **At sign-up:** the email starters are copied into the new workspace.
- **Later:** Messaging → Starter templates adds any that are missing. A name already in use is refused with 409.
- **WhatsApp and SMS starters:** they need the provider's approved template ID, so they are not added automatically.

## Also changed

The AI insights prompt no longer says "healthcare clinics". It now speaks of businesses of any kind.
