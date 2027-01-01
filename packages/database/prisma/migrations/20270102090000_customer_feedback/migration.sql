-- CreateEnum
CREATE TYPE "FeedbackTrigger" AS ENUM ('LEAD_WON', 'LEAD_LOST', 'APPOINTMENT_COMPLETED', 'FOLLOW_UP_DONE');

-- CreateEnum
CREATE TYPE "FeedbackStatus" AS ENUM ('SCHEDULED', 'SENT', 'SKIPPED', 'ANSWERED');

-- CreateTable
CREATE TABLE "FeedbackSettings" (
    "organisationId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "templateId" UUID,
    "leadWon" BOOLEAN NOT NULL DEFAULT true,
    "leadWonDelayHours" INTEGER NOT NULL DEFAULT 24,
    "appointmentCompleted" BOOLEAN NOT NULL DEFAULT true,
    "appointmentDelayHours" INTEGER NOT NULL DEFAULT 2,
    "leadLost" BOOLEAN NOT NULL DEFAULT false,
    "leadLostDelayHours" INTEGER NOT NULL DEFAULT 24,
    "followUpDone" BOOLEAN NOT NULL DEFAULT false,
    "followUpDelayHours" INTEGER NOT NULL DEFAULT 24,
    "cooldownDays" INTEGER NOT NULL DEFAULT 30,
    "lowRatingMax" INTEGER NOT NULL DEFAULT 3,
    "reviewUrl" VARCHAR(500),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FeedbackSettings_pkey" PRIMARY KEY ("organisationId")
);

-- CreateTable
CREATE TABLE "FeedbackRequest" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "trigger" "FeedbackTrigger" NOT NULL,
    "leadId" UUID,
    "appointmentId" UUID,
    "taskId" UUID,
    "status" "FeedbackStatus" NOT NULL DEFAULT 'SCHEDULED',
    "sendAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    "skipReason" VARCHAR(200),
    "messageId" UUID,
    "tokenHash" CHAR(64),
    "tokenEnc" TEXT,
    "expiresAt" TIMESTAMP(3),
    "rating" INTEGER,
    "comment" VARCHAR(2000),
    "answeredAt" TIMESTAMP(3),
    "followUpTaskId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeedbackRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackRequest_tokenHash_key" ON "FeedbackRequest"("tokenHash");

-- CreateIndex
CREATE INDEX "FeedbackRequest_status_sendAt_idx" ON "FeedbackRequest"("status", "sendAt");

-- CreateIndex
CREATE INDEX "FeedbackRequest_organisationId_customerId_createdAt_idx" ON "FeedbackRequest"("organisationId", "customerId", "createdAt");

-- CreateIndex
CREATE INDEX "FeedbackRequest_organisationId_answeredAt_idx" ON "FeedbackRequest"("organisationId", "answeredAt");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackRequest_organisationId_id_key" ON "FeedbackRequest"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackRequest_trigger_leadId_key" ON "FeedbackRequest"("trigger", "leadId");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackRequest_appointmentId_key" ON "FeedbackRequest"("appointmentId");

-- CreateIndex
CREATE UNIQUE INDEX "FeedbackRequest_taskId_key" ON "FeedbackRequest"("taskId");

-- AddForeignKey
ALTER TABLE "FeedbackSettings" ADD CONSTRAINT "FeedbackSettings_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeedbackRequest" ADD CONSTRAINT "FeedbackRequest_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE CASCADE ON UPDATE CASCADE;


ALTER TABLE "FeedbackSettings" ADD CONSTRAINT "FeedbackSettings_rules" CHECK (
  "leadWonDelayHours" BETWEEN 0 AND 720 AND "appointmentDelayHours" BETWEEN 0 AND 720 AND "leadLostDelayHours" BETWEEN 0 AND 720
  AND "followUpDelayHours" BETWEEN 0 AND 720 AND "cooldownDays" BETWEEN 0 AND 365 AND "lowRatingMax" BETWEEN 0 AND 4
);
ALTER TABLE "FeedbackRequest" ADD CONSTRAINT "FeedbackRequest_rules" CHECK (
  ("rating" IS NULL OR "rating" BETWEEN 1 AND 5) AND (("status" = 'ANSWERED') = ("rating" IS NOT NULL))
  AND num_nonnulls("leadId", "appointmentId", "taskId") = 1
);

-- Tenant isolation, like every tenant-owned table.
ALTER TABLE "FeedbackSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FeedbackSettings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "FeedbackSettings" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "FeedbackRequest" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FeedbackRequest" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "FeedbackRequest" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
