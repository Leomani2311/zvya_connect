-- Background jobs (Phase 4): transactional outbox, campaign run lock, and send-once guards.
-- Additive only, so the previous app version keeps working against this schema (docs/CONTAINER.md).

-- Campaign run lock and recipient snapshot.
ALTER TABLE "Campaign" ADD COLUMN     "leaseOwner" VARCHAR(100),
ADD COLUMN     "leaseUntil" TIMESTAMP(3),
ADD COLUMN     "recipientsReadyAt" TIMESTAMP(3);

-- Set just before a provider call, so an interrupted send is never repeated.
ALTER TABLE "Message" ADD COLUMN     "sendStartedAt" TIMESTAMP(3);

CREATE TABLE "OutboxJob" (
    "id" UUID NOT NULL,
    "organisationId" UUID,
    "type" VARCHAR(40) NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "publishAttempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMP(3),
    "lastError" VARCHAR(500),

    CONSTRAINT "OutboxJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OutboxJob_publishedAt_createdAt_idx" ON "OutboxJob"("publishedAt", "createdAt");

-- One message per customer per campaign. Campaigns sent by the old in-process sender also wrote
-- one message per customer, so existing rows satisfy this; if this statement fails, list the
-- duplicates with:
--   SELECT "organisationId", "campaignId", "customerId", count(*) FROM "Message"
--   WHERE "campaignId" IS NOT NULL GROUP BY 1, 2, 3 HAVING count(*) > 1;
CREATE UNIQUE INDEX "Message_organisationId_campaignId_customerId_key" ON "Message"("organisationId", "campaignId", "customerId");

-- Row-level security. A tenant reads and writes only its own jobs. Account emails (verification,
-- password reset) belong to no organisation: any context may add such a row, but only the system
-- context (the worker) can read it. Rows are therefore inserted without RETURNING (createMany).
ALTER TABLE "OutboxJob" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OutboxJob" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "OutboxJob"
  USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation())
  WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation() OR "organisationId" IS NULL);
