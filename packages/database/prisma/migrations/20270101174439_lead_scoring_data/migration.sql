-- Lead data for scoring: enquiry message, product of interest, structured lost reason, first contact.
-- Also moves the ad-lead receipt key into the schema (same protection, tracked by Prisma).

-- CreateEnum
CREATE TYPE "LostReasonCode" AS ENUM ('PRICE', 'TIMING', 'COMPETITOR', 'NO_RESPONSE', 'NOT_A_FIT', 'NO_LONGER_NEEDED', 'SPAM_OR_DUPLICATE', 'OTHER');

-- DropForeignKey
ALTER TABLE "AdLeadReceipt" DROP CONSTRAINT "AdLeadReceipt_connectionId_fkey";

-- DropForeignKey
ALTER TABLE "AdLeadReceipt" DROP CONSTRAINT "AdLeadReceipt_connection_org_fkey";

-- Replaced by the schema-declared (organisationId, id) key below, so Prisma tracks it.
ALTER TABLE "AdLeadConnection" DROP CONSTRAINT "AdLeadConnection_id_org_key";

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "enquiryMessage" VARCHAR(2000),
ADD COLUMN     "firstContactAt" TIMESTAMP(3),
ADD COLUMN     "lostReasonCode" "LostReasonCode",
ADD COLUMN     "productId" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "AdLeadConnection_organisationId_id_key" ON "AdLeadConnection"("organisationId", "id");

-- CreateIndex
CREATE INDEX "Lead_organisationId_productId_idx" ON "Lead"("organisationId", "productId");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_organisationId_productId_fkey" FOREIGN KEY ("organisationId", "productId") REFERENCES "KnowledgeProduct"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdLeadReceipt" ADD CONSTRAINT "AdLeadReceipt_organisationId_connectionId_fkey" FOREIGN KEY ("organisationId", "connectionId") REFERENCES "AdLeadConnection"("organisationId", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A reason code only on a lost lead.
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_lost_reason_code_check" CHECK ("lostReasonCode" IS NULL OR "status" = 'LOST');

-- ---------- Backfill: first contact = the first stage move after the lead was created ----------
SET LOCAL app.rls_bypass = 'on';
DO $$ BEGIN
  IF to_regrole('zyva_system') IS NOT NULL AND pg_has_role(current_user, 'zyva_system', 'MEMBER') THEN SET LOCAL ROLE zyva_system; END IF;
END $$;
UPDATE "Lead" l SET "firstContactAt" = e.first_move
FROM (SELECT "leadId", min("createdAt") AS first_move FROM "LeadEvent" WHERE "eventType" = 'STAGE_CHANGED' GROUP BY "leadId") e
WHERE e."leadId" = l."id" AND l."firstContactAt" IS NULL;
RESET ROLE;
