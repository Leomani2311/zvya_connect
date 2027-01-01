-- Rollback for 20270101174439_lead_scoring_data. Removes the new lead columns (their data is lost:
-- enquiry messages, products, reason codes, first-contact times) and restores the earlier ad-lead key.
BEGIN;
ALTER TABLE "Lead" DROP CONSTRAINT IF EXISTS "Lead_lost_reason_code_check";
ALTER TABLE "Lead" DROP CONSTRAINT IF EXISTS "Lead_organisationId_productId_fkey";
DROP INDEX IF EXISTS "Lead_organisationId_productId_idx";
ALTER TABLE "Lead" DROP COLUMN IF EXISTS "enquiryMessage", DROP COLUMN IF EXISTS "firstContactAt", DROP COLUMN IF EXISTS "lostReasonCode", DROP COLUMN IF EXISTS "productId";
DROP TYPE IF EXISTS "LostReasonCode";
ALTER TABLE "AdLeadReceipt" DROP CONSTRAINT IF EXISTS "AdLeadReceipt_organisationId_connectionId_fkey";
DROP INDEX IF EXISTS "AdLeadConnection_organisationId_id_key";
ALTER TABLE "AdLeadConnection" ADD CONSTRAINT "AdLeadConnection_id_org_key" UNIQUE ("id", "organisationId");
ALTER TABLE "AdLeadReceipt" ADD CONSTRAINT "AdLeadReceipt_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "AdLeadConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdLeadReceipt" ADD CONSTRAINT "AdLeadReceipt_connection_org_fkey" FOREIGN KEY ("connectionId", "organisationId") REFERENCES "AdLeadConnection"("id", "organisationId") ON DELETE CASCADE;
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270101174439_lead_scoring_data';
COMMIT;
