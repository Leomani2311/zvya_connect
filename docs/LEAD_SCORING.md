# Lead scoring: how it works today, and the plan for AI scoring

## 1. How the score is calculated today

Every open lead gets a score from 0 to 100. The score comes from **fixed rules** in `apps/api/src/modules/reports/scoring.ts`, not from AI, so the same facts always give the same score.

1. Every lead starts at **40**.
2. Each signal adds or takes away points:

| Signal | Points | Data it uses |
| --- | --- | --- |
| Priority | Urgent +20, high +12, normal 0, low −8 | `Lead.priority` |
| Lead source track record | −20 to +20 | Share of the same source's leads won in the last 180 days (won ÷ closed, smoothed so a new source counts as 50%) |
| Pipeline progress | +6 per stage move, up to +18 | `LeadEvent` of type `STAGE_CHANGED` |
| Appointments | Attended +20, or upcoming +15 | `Appointment.status` linked to the lead |
| Missed appointment | −10 | `Appointment.status = NO_SHOW` |
| Lead age | New in 2 days +10; over 2 weeks −8; over 30 days −15 | `Lead.createdAt` |
| Not contacted | −10 when still in its first stage after 2 days | Stage moves and age |
| Overdue follow-ups | −5 each, up to −15 | Open `FollowUpTask` past `dueAt` |
| No owner | −5 | `Lead.assignedUserId` |

3. The total is kept between 0 and 100.
4. **Hot** is 70 and over, **warm** is 40 to 69, and **cold** is under 40.

### Where it shows

- **On lead cards:** the Leads board shows "Hot · 82" on each card.
- **Score panel:** selecting the score opens a panel with the starting 40, every signal with its points, the total, and "How lead scores work" (the rules above, served by the API so they always match the code).
- **Endpoints:**
  - `GET /organisations/:id/reports/lead-scores` returns `score`, `band`, `reasons` (top 3) and `breakdown` (every signal) for up to 500 open leads.
  - `GET /organisations/:id/reports/lead-scoring` returns the rules.

### What it can't do

- **Same weights everywhere:** every organisation gets the same weights. A clinic's appointment means more than a retailer's, and the rules don't know it.
- **No learning:** the points were chosen by hand, and no one has checked them against which leads actually converted.
- **Only activity is used:** the score ignores what the person asked for, the product or service they want, their budget and timeline, and how they respond to messages.
- **Source is the only history:** everything else about past leads is ignored.

## 2. AI-enabled scoring: the plan

### Approach

Two layers, each switched on separately.

1. **A conversion model per organisation** (the main score).
   - Trained on that organisation's own closed leads (won vs lost), in the background worker. It outputs the chance a lead converts.
   - The model is a regularised logistic regression first, with gradient-boosted trees only if they clearly beat it. The reasons:
     - It is fast, cheap and gives the same answer every time.
     - Each input's contribution can be shown in the same "Why this score" panel, as today.
   - It is trained on one organisation's data only. Pooling data across organisations would break tenant isolation unless customers agree, so it is a separate decision.
2. **AI qualification of the enquiry** (optional, with Claude).
   - Claude reads the enquiry message and notes and pulls out:
     - intent (ready to buy, comparing, just asking);
     - product interest;
     - urgency and timeline;
     - budget mentions.
   - These become inputs to layer 1. Claude is not the scorer: a language model alone would be costly, vary between runs and be hard to explain.
   - **This needs your decision:** it sends customer-written text to Claude. Today no customer data is sent to AI.

**Fallback:** an organisation without enough history keeps the rule-based score. Each score shows whether it came from rules or the model.

### Data: what we have and what to add

**Already captured, usable now:**

| Data | Where |
| --- | --- |
| Source, and ad campaign / ad group / ad / form / click IDs for Google Ads | `Lead.source`, `Lead.sourceDetail` (filled for Google Ads leads from this release) |
| Priority, stage changes and their timing, time in each stage | `Lead`, `LeadEvent` |
| Time to first contact | First `STAGE_CHANGED` event after `createdAt` |
| Appointments booked, attended, missed | `Appointment` |
| Follow-ups done, overdue | `FollowUpTask` |
| Messages sent, delivered, read; consent given or withdrawn | `Message`, `ConsentRecord` |
| Returning customer, earlier leads and their outcomes | `Customer`, other `Lead` rows |
| Branch, owner, team, city, company, custom fields | `Lead`, `Customer` |
| Day and hour of the enquiry | `Lead.createdAt` |
| Outcome to learn from | `Lead.status` (CONVERTED / LOST), `convertedAt`, `lostAt` |

**To add, in order of value:**

| # | Data | Why | Change |
| --- | --- | --- | --- |
| 1 | **Enquiry message**: what the person wrote | The strongest signal of intent | A message field on the enquiry form, quick capture and Google Ads custom questions, stored on the lead |
| 2 | **Product or service of interest** | Some products convert far better | A lead field linked to Company knowledge products |
| 3 | **Deal value**: expected and won amount | Score by value, not just likelihood; report revenue by source | `Lead.expectedValue`, `Lead.wonValue` |
| 4 | **Structured lost reasons** | Learn why leads are lost (price, timing, competitor, no response) | A pick-list replacing free-text `lostReason` |
| 5 | **Replies and engagement** | Whether the person replies is a strong signal | Needs the WhatsApp inbox (incoming messages); read receipts already exist |
| 6 | **First response time** as a stored fact | Speed of reply drives conversion | A `firstContactAt` set by the first call, message or stage move |
| 7 | **Ad attribution for Meta and tracked links** | Compare campaigns, not just platforms | `sourceDetail` from Zapier/Make fields and UTM parameters on tracked links |
| 8 | **Score history** | Check whether scores predicted outcomes, and train on what was known at the time | A daily snapshot of each open lead's score and inputs |

### Phases

| Phase | What | Done when |
| --- | --- | --- |
| **0: done** | Full breakdown in the score panel, the rules served by the API, rule tests; Google Ads attribution stored | This release |
| **1: data — done, except deal value** | Enquiry message, product of interest, structured lost reasons, first contact time, UTM on tracked links. Deal value waits for decision 2 | Migration `20270101174439_lead_scoring_data` (rollback tested); `test/lead-data.test.ts` |
| **2: measure** | Daily score snapshots; a report of conversion rate by band | We know how well today's rules predict |
| **3: model (shadow)** | Nightly training per organisation in the worker, with a minimum of about 200 closed leads and at least 30 won and 30 lost. The model runs next to the rules without being shown | On held-back leads, the model beats the rules on AUC and calibration |
| **4: model (live)** | Show the model score with its reasons, marked "Predicted", behind the entitlement key `aiLeadScoring` | Staff can see why; switching it off falls back to rules at once |
| **5: AI qualification** | Claude reads enquiry text (names, phones and emails removed first), with a daily quota and an audit entry per call | Only after the data decision below; measured uplift over phase 4 |
| **6: feedback** | "This score is wrong" from staff, and suggested next steps | Feedback used in training |

### Safeguards

- **Tenant isolation:** each organisation's model is trained and stored under its own organisation, and tests cover it like every other tenant table.
- **People decide:** a score orders the work and never closes, rejects or messages a lead on its own.
- **Explainable:** every score shows its reasons, as today.
- **Privacy (India's DPDP Act):**
  - scoring uses data collected to answer the enquiry, for that purpose only;
  - nothing leaves our systems unless layer 2 is approved;
  - retention follows `docs/DATA_RETENTION.md`.
- **Entitlements:** `aiLeadScoring` is added to the feature registry, but not linked to any plan until plan mapping is approved, as CLAUDE.md requires.
- **Rollback:** turning the feature off brings back rule scores straight away. Stored models and snapshots can be deleted without touching leads.

### Decisions needed

1. **Layer 2:** may enquiry text and notes be sent to Claude? This is the same open decision as company knowledge sprint A1.
2. **Deal value:** should it be a field for every organisation, or only for those that use it?
3. ~~Pooled baseline~~ **Approved (2027-01-01):** organisations may opt in to a shared model. See below.

### Decision: shared model, opt-in (approved 2027-01-01)

Organisations can choose to contribute to, and use, a shared model trained across every organisation that has opted in. New organisations get a predicted score from their first lead instead of waiting for about 200 closed leads of their own.

- **Opt-in, off by default:**
  - an owner turns it on in Settings, with a plain explanation of what is shared;
  - the choice is recorded with who made it and when, and audited;
  - turning it off is as easy as turning it on.
- **What is shared:** only derived numbers, such as:
  - days to first contact;
  - counts of stage moves and appointments;
  - the source category (Google Ads, Website, Walk-in and so on);
  - the industry and business size;
  - won or lost.
  Never names, phone numbers, emails, cities, notes, enquiry text, custom-field values or organisation names. These numbers are put together inside each organisation's own scope by the worker; raw records never leave it.
- **Shared model and own model:**
  - an opted-in organisation uses the shared model until it has enough history of its own;
  - after that, its own model is used, or a blend if that measures better;
  - an organisation that never opts in keeps rule-based scores until its own model is ready.
- **Opting out:**
  - its data is left out of the next training run, and the shared model is retrained without it;
  - its own scores fall back to its own model or the rules at once.
- **Not shown to anyone:** the shared model's training data itself. Reports show only the organisation's own results.
- **Before it goes live:**
  - the terms and privacy notice for customers need a clause on sharing these numbers, checked for India's DPDP Act;
  - opt-in is a setting with a stored consent record, not a subscription plan feature (no plan mapping until approved, per CLAUDE.md).
- **Phase:** part of phase 3, trained and checked in shadow first like each organisation's own model.

## Phase 1: what is captured now

| Data | Where it comes from | Stored in |
| --- | --- | --- |
| Enquiry message | Enquiry form ("How can we help?"), New enquiry and lead forms, the lead panel, the API (`enquiryMessage`), Google Ads form questions ("Question: answer" lines) | `Lead.enquiryMessage`, up to 2,000 characters |
| Product of interest | New enquiry and lead forms, the lead panel, the API (`productId`) | `Lead.productId`, a Company knowledge product of the same organisation. Deleting the product clears it |
| Lost reason | Asked whenever a lead moves to a lost stage: price, not the right time, chose someone else, stopped responding, not a fit, no longer needed, spam or duplicate, other; plus an optional note | `Lead.lostReasonCode` (a lost lead only, checked by the database), `Lead.lostReason` |
| First contact | The first stage move, personal message sent or appointment booked. Campaign messages don't count. Set once | `Lead.firstContactAt`; existing leads were filled in from their first stage move |
| Campaign tags | `utm_*` tags on tracked links (source, medium, campaign, content, term) | `Lead.sourceDetail.utm` |

The Leads board shows how long each uncontacted lead has waited. The list shows time to first contact. Enquiry messages are customer data: they stay in the organisation (row-level security), are never sent to AI until decision 1 is made, and will be removed along with the customer when erasure is built.
