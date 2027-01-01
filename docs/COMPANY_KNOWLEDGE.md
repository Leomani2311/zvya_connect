# Company knowledge and AI-drafted templates

A business tells ZyvaConnect about itself (Settings → Company knowledge), in three tabs:

- **Company:** name, industry, size, website, LinkedIn page, phone, booking link, description, who its customers are, other company information, common questions, tone and words to avoid.
- **Products:** each product or service with its description, price, value proposition, customer pain points and key features, edited in a side panel.
- **Customers & results:** case studies, testimonials and results, each with an optional title and customer and a list of measurable outcomes.

People edit a **draft** and **publish** it. Only the published version is used, in two places:

1. **Placeholders.** Templates may use `{{business_name}}`, `{{booking_link}}`, `{{website}}` and `{{phone}}` as well as `{{first_name}}` and `{{full_name}}`. `{{clinic_name}}` is kept as an older name for `{{business_name}}`, so existing templates still work.
2. **AI drafts.** Messaging → Templates → "Draft with AI" writes a template from the published knowledge only.

Ideal customer profiles and documents are later sprints (K2 and D1).

It works for any kind of business and makes no industry assumptions.

## Data

Migration `20270101152331_knowledge_products_stories` builds on `20270101141543_company_knowledge`. Both have rollbacks in `packages/database/sql/rollback/`. Every table has RLS `tenant_isolation`.

- **`CompanyKnowledge`** is the draft's company tab, one row per organisation.
  - **Fields:** the company fields listed above, plus `faqs` (at most 30).
  - **Checks:** the database checks the size bands, that links start with http(s), and that LinkedIn links are `https://…linkedin.com/…`.
  - **`version`:** goes up with each save of the company tab. It is 0 when the row was created by adding a product before the company tab was ever saved.
  - **`revision`:** goes up with every draft change, products and stories included.
  - **`publishedRevision`:** the revision that was last published.
- **`KnowledgeProduct`** (at most 30) and **`KnowledgeStory`** (at most 50, of kind `CASE_STUDY`, `TESTIMONIAL` or `RESULT`).
  - Each row has its own `version`, so two people can't overwrite each other's edit.
  - New rows go to the end of the list.
  - The caps are checked under a per-organisation lock. They are sanity limits, not plan limits.
- **`KnowledgePublication`** holds one row per publish (version 1, 2, 3 …) with a full copy of the draft (`PublishedKnowledge` in `knowledge.ts`).
  - A trigger refuses any update, so each version stays exactly as published.
  - Rows are kept, not pruned.

**Saving:**
- A company-tab save carries `basedOn`, its version. A product or story edit carries `basedOn`, that item's version.
- Publishing carries `basedOn`, the draft revision the person was looking at.
- If anything changed meanwhile, the request is refused with 409 `KNOWLEDGE_CHANGED`.

**Audit entries**, with ids and counts only and never content:
- `knowledge.updated`;
- `knowledge.product_created`, `knowledge.product_updated`, `knowledge.product_deleted` (and the same three for stories);
- `knowledge.published`, with the version and counts.

## Draft and published

- `GET /organisations/:id/knowledge` returns:
  - the draft (`company`, `products`, `stories`);
  - `version` and `revision`;
  - `published`: the latest version and when it was published, or null;
  - `unpublishedChanges`;
  - suggestions from sign-up: name, phone, industry, size band;
  - the caps.
- `POST …/knowledge/publish { basedOn }` copies the draft into a new publication. Refusals:
  - 400 `KNOWLEDGE_EMPTY`: nothing has been entered yet;
  - 409 `KNOWLEDGE_PUBLISHED`: nothing changed since the last publish;
  - 409 `KNOWLEDGE_CHANGED`: the draft changed since the person loaded it.

  Two people publishing at once get one new version between them; the other request gets a conflict.
- Placeholders and AI drafts read only the latest publication. Until the first publish:
  - `{{business_name}}` is the organisation's name;
  - the links and phone are treated as missing (`KNOWLEDGE_MISSING` at send time);
  - AI drafts are refused with `KNOWLEDGE_EMPTY`.

**Contract change (Sprint K1).**
- `PUT /knowledge` no longer accepts `offers` or `proof`. Sending them is a 400 `VALIDATION_ERROR`: use the product and story routes instead.
- `GET /knowledge` now nests the company fields under `company`.
- The only client was the Company knowledge page, updated in the same change.

**Existing data.**
- The migration turns each saved offer into a product and each result into a `RESULT` story, in the same order. Blank entries are skipped.
- It publishes every existing row as version 1, so templates that sent before the migration send the same text after it.
- The copy runs as `zyva_system` (role separation) or with the RLS bypass setting. Without that, FORCE RLS would hide the rows from the owner.

**Rollback.**
- It rebuilds `offers` (at most 30) and `proof` (at most 20) from the draft's products and stories.
- It drops the new tables and columns.
- It loses:
  - the new company fields;
  - products' value propositions, pain points and features;
  - stories' titles, customers and outcomes;
  - every published version.
- The older build uses the draft directly, so any unpublished changes go live.
- Run it only after deploying the build from before this migration.

## Who can do what

| Action | Feature | Permission |
| --- | --- | --- |
| Read knowledge (draft and status) | `companyKnowledge` | member |
| Save the company tab, add/edit/remove products and stories | `companyKnowledge` | `settings.manage` |
| Publish | `companyKnowledge` | `settings.manage` |
| Draft with AI | `companyKnowledge` + `messaging` | `campaigns.manage` |
| Starter templates | `messaging` | `campaigns.manage` |

`companyKnowledge` is a registry feature. It is on by default and can be switched off per organisation like any other feature.

All of this is enforced on the server. The page hides edit controls from members without `settings.manage` and shows them everything read-only. Another organisation's routes return 403. Its product or story ids, used through your own organisation's routes, return 404 and change nothing. RLS hides the rows either way.

## Sending

A template that uses `{{booking_link}}`, `{{website}}` or `{{phone}}` can be saved at any time. It can only be sent once the **published** Company knowledge has that value:

- **Sending one message or starting a campaign:** refused with 400 `KNOWLEDGE_MISSING`.
- **Queued campaign messages:** if the value has been removed since the campaign started, each message fails with a readable reason.

No message is ever sent with an empty link.

## AI drafts

`POST /organisations/:id/messaging/templates/draft` takes `{ channel, purpose, goal }`.

**What the model sees.** The prompt contains the published company knowledge and the request. That covers company details, products with their value propositions, pain points and features, and stories with their outcomes. The system prompt says to quote stories and outcomes only as written. It never contains customer data. Links are passed only as "has a booking link: yes/no", never the URLs themselves.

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

## Not included yet (Sprint K1)

- Reordering products and stories (new ones go to the end).
- Discarding the draft back to the published version, and browsing or restoring older versions. They are stored, but the page doesn't show them yet.
- A separate permission for knowledge: it uses `settings.manage` until that decision is made.
- Ideal customer profiles (K2), documents (D1) and the template editor (T1).
