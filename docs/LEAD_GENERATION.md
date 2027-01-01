# Lead generation: plan

**Status:** G1 (prospect lists) is built. Decisions made on 2027-01-02: each business adds its own Google Maps key and pays Google directly; only place IDs are stored until a team member confirms details. G4, G2 and G3 are not started.

Apollo-style prospecting for ZyvaConnect, adapted to the businesses we serve. Most of them sell locally, so the main source of prospects is **Google Maps**. The four modules approved to plan are prospect lists, outreach sequences, website visitor tracking and enrichment. Outreach rules are a setting each business controls.

## What we can and can't do with Google Maps

Google's Places API policies allow a **place ID** to be stored without a time limit. Other Places content (name, address, phone, website, rating) must not be pre-fetched, cached or stored beyond what the policies allow. Places results also need Google attribution, and may only be shown on a Google map if shown on a map at all. Sources:
- [Places API policies](https://developers.google.com/maps/documentation/places/web-service/policies)
- [Maps service terms](https://cloud.google.com/maps-platform/terms/maps-service-terms)

Check the live pages before launch, as Google changes them.

So the design is:

1. **Search:** a team member searches Maps ("interior designers in Chennai", "gyms near Anna Nagar"). Results come live from Google and are shown with Google attribution. Nothing is stored yet.
2. **Save to a prospect list:** only the place ID is stored, with the list and our own notes. Opening the prospect fetches fresh details from Google each time.
3. **Becomes ours when confirmed:** when the team actually reaches the business (a call, a visit, a reply), the team member confirms the contact details. They're then saved as a customer and lead like any other. That record is the business's own first-party data, with a `source` of "Google Maps prospecting" and the place ID kept for reference.
4. **Reports** count prospects, contacts and conversions per list and per search, not Google's content.

**Cost:** Google bills per request by the fields asked for. Contact fields (phone, website) cost more than IDs and names. Searches ask only for what is shown, and details are fetched only when a prospect is opened. [Pricing by SKU](https://developers.google.com/maps/billing-and-pricing/sku-details/places).

## Modules

| # | Module | What it does | Main pieces |
| --- | --- | --- | --- |
| G1 | **Prospect lists** | Search Google Maps by category and area, save results to lists, mark status (new, contacted, not interested, converted), convert to a lead after confirming details. Filters come from the ICP (sprint K2): industry, area, rating, whether they have a website | `ProspectList`, `Prospect` (place ID, status, owner, notes), Maps search service, attribution, convert-to-lead |
| G2 | **Outreach sequences** | Multi-step email (and WhatsApp/SMS to opted-in contacts) with waits between steps, stop on reply or unsubscribe, daily send limits per sender, using published templates | `Sequence`, `SequenceStep`, `Enrolment`, worker schedule, reply and unsubscribe handling, the business's outreach setting |
| G3 | **Website visitor tracking** | A small script for the business's own website. It records page visits by *known* leads, identified from a tracked link they clicked or the enquiry form they filled in, as a buying signal for scoring. Anonymous visitors are counted, not identified | Script with a cookie notice hook, `VisitEvent`, signal in the lead panel and scoring |
| G4 | **Enrichment** | On request, fill in a lead's or customer's company details (website, category, rating, address) from Google Maps by place ID, or from a connected data provider | Enrich action, provider connection (key per business), usage metering |

Order: G1 → G4 → G2 → G3. Prospects come first; enrichment reuses the Maps service; sequences need prospects to send to; visitor tracking is a scoring signal.

## Outreach setting (each business decides)

Each business picks its mode in Settings. Changing it is owner-only and audited.

- **Consented contacts only.**
- **Email to prospects, other channels only with consent** (the default).
- **Any channel.** Shown with a clear notice that the business is responsible for the legal basis under India's DPDP Act, and that WhatsApp's own rules still apply, since WhatsApp template messages need opt-in.

In every mode, whatever the business picks:
- every outreach message says who is sending and why;
- every email has one-click unsubscribe;
- an unsubscribe or "stop" is honoured straight away and permanently for that channel;
- daily send limits protect the business's email and WhatsApp reputation;
- only published templates can be used.

## Security, tenancy, entitlements

- **Tenant isolation:** every new table is tenant-owned with row-level security and covered by the RLS tests.
- **Permissions:**
  - `prospects.manage` for lists and conversion;
  - `sequences.manage` to create and start sequences;
  - the existing `integrations.manage` for keys and the website script.
- **Entitlements:** feature keys `prospecting`, `sequences`, `visitorTracking` and `enrichment` go into the registry, with usage meters for Maps requests and sequence sends. No plan mapping until approved (CLAUDE.md).
- **Keys:** a Google Maps key is stored encrypted, like channel credentials. Whose key it is, is decision 1 below.

## Decisions needed

1. **Whose Google Maps key?**
   - (a) Each business adds its own key and pays Google directly. This is simplest, and there's no cost risk to the platform.
   - (b) One platform key, metered per business against an allowance. This is easier for customers, but the platform pays Google and needs limits.
2. **Storage approach:** confirm the approach above: place IDs only until a team member confirms details. The alternative, copying Google's details straight into the CRM, is simpler but against Google's policies.
3. **Start with G1 (prospect lists)?**

## G1 as built

- **API:** `organisations/:id/prospecting/...` (see docs/openapi.yaml, tag `prospecting`).
  - Feature key `prospecting`.
  - Permission `prospects.manage` (built-in: owner, admin, marketing manager, sales manager).
  - The Maps key needs `integrations.manage`.
  - Converting also needs `records.write`.
- **Storage:**
  - `PlacesConnection`: the key, sealed with `encryptSecret("maps-api-key")`; `secrets:reencrypt` covers it.
  - `ProspectList`.
  - `Prospect`: place ID, status, notes, owner, and the lead it became.
  - All three tables use row-level security.
- **Google calls** (`apps/api/src/modules/prospecting/places.ts`):
  - Search asks for the fields a result row shows.
  - A list page looks up 25 places with a summary field mask.
  - Opening a prospect fetches contact fields.
  - Every call is counted in `PlacesConnection.requestCount`, so the business can compare it with its Google bill.
  - Google's error text is never passed on: errors are `MAPS_REQUEST_FAILED` with reason `KEY_REJECTED`, `QUOTA`, `NOT_FOUND` or `UNAVAILABLE`.
- **Limits:**
  - 20 places per save.
  - 1,000 prospects per list (`PROSPECT_LIST_FULL`).
  - Search is throttled to 30 requests a minute per client.
- **Conversion:** uses the quick-lead path with source "Google Maps" and `sourceDetail {platform: "google-maps", placeId, prospectListId}`. The customer gets `companyName`.
- **Tests:** `apps/api/test/prospecting.test.ts`, using a fake Google.
- **Rollback:** `packages/database/sql/rollback/20270101200000_prospecting.sql`. It drops the prospecting tables; leads made from prospects stay.
