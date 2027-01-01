-- Rollback for 20270101165444_ad_lead_connections. Removes Google Ads connections and their lead
-- receipts. Leads already received stay (their source stays "Google Ads"). Deploy an API build from
-- before the migration first, and remove the webhook from the Google Ads lead forms.
BEGIN;
DROP TABLE IF EXISTS "AdLeadReceipt";
DROP TABLE IF EXISTS "AdLeadConnection";
DROP TYPE IF EXISTS "AdPlatform";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270101165444_ad_lead_connections';
COMMIT;
