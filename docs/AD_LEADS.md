# Ads and lead sources

Enquiries from ad platforms become leads, tagged with the platform as their source, so they show in the pipeline, lead scores and cost-per-lead reports. Set up in **Settings → Messaging → Ads and lead sources**.

| Platform | How leads arrive | Source name |
| --- | --- | --- |
| Google Ads (lead form assets) | Google's webhook, sent straight to ZyvaConnect | Google Ads |
| Meta lead ads (Facebook, Instagram) | Zapier or Make, with an integration API key (`/settings/integrations`) | as set in the zap |
| Google Business Profile | Tracked enquiry-form link as the profile's website or booking link | Google Business Profile |
| ChatGPT ads | Tracked enquiry-form link as the ad's destination URL | ChatGPT Ads |

Google Business Messages was shut down by Google in 2024, so Google Business Profile has no direct lead feed. ChatGPT ads offer a pixel and a conversions API but don't deliver leads to CRMs, so the enquiry form is the route for both.

## Google Ads webhook

- **Connect:** `POST /organisations/:id/ad-leads/google-ads/key` (permission `integrations.manage`, 10/min) returns:
  - the key (`zg_…`), once;
  - the webhook path, `/public/ad-leads/google-ads/:connectionId`.
  Only the key's SHA-256 is stored, with its last 4 characters as a hint. Calling the endpoint again makes a new key: the URL stays and the old key stops working.
- **In Google Ads:** the lead form asset → **Lead delivery → Webhook integration**: paste the URL and the key, then **Send test data**.
- **Receiving:** `POST /public/ad-leads/google-ads/:connectionId` (120/min per IP, body ≤ 16 KB). Google's request:
  - its key (`google_key`) is compared in constant time (`403 AD_LEAD_KEY_INVALID`);
  - `is_test: true` only records the time of the test: no lead is made;
  - a `lead_id` seen before is accepted once and ignored after that (Google retries), kept in `AdLeadReceipt`;
  - name, email, phone and city come from `user_column_data` (FULL_NAME or FIRST/LAST_NAME, EMAIL/WORK_EMAIL, PHONE_NUMBER/WORK_PHONE, CITY). Without a phone or email the request gets `400 AD_LEAD_NO_CONTACT`;
  - the campaign, ad group, ad, form and click IDs are kept in `Lead.sourceDetail` for reports and lead scoring. They contain no personal data;
  - a paused connection, or lead capture switched off for the organisation, gives `403 AD_LEADS_OFF`.
- **Leads:** each lead goes through the same path as the website form: an existing customer is matched by phone or email; a repeat within a short time is not duplicated; consent is recorded as "Enquiry form (Google Ads)"; and the lead is audited.
- **Manage:** `PATCH …/google-ads { active }` pauses or resumes, and `DELETE …/google-ads` disconnects. Leads already received stay. Each is audited as `ad_connection.created`, `key_rotated`, `paused`, `resumed` or `removed`.

## Tracked links

`/capture?key=<form key>&source=<source>`. The form sends `source`, and the server maps only known values (`google-business-profile`, `chatgpt-ads`, `google-ads`, `meta-ads`) to a source name. Anything else is recorded as Website, so text from the public is never stored as a source. Each tracked source is added to Fields & sources so spend can be recorded against it.

## Data and isolation

- **Tables:** `AdLeadConnection` (one per organisation and platform) and `AdLeadReceipt`. Both have row-level security like every tenant table.
- **Receipt ownership:** a receipt's foreign key includes the organisation, so a receipt can only point at its own organisation's connection.
- **Migration:** `20270101165444_ad_lead_connections`. Rollback: `packages/database/sql/rollback/20270101165444_ad_lead_connections.sql`. It drops both tables; leads already made stay.
- **Tests:** `apps/api/test/ad-leads.test.ts` covers the key, test data, duplicates, rotation, refusals, permissions, other organisations and tracked links.
