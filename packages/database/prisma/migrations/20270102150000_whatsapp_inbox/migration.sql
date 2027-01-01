-- WhatsApp Inbox: conversations, inbound messages and verified WhatsApp numbers. Additive only:
-- existing messages become OUTBOUND with no conversation; existing WhatsApp channels start unverified.
-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('OUTBOUND', 'INBOUND');

-- CreateEnum
CREATE TYPE "ConversationStatus" AS ENUM ('OPEN', 'RESOLVED');

-- AlterEnum
-- IF NOT EXISTS: the rollback cannot remove an enum value, so reapplying after it must not fail.
ALTER TYPE "MessageStatus" ADD VALUE IF NOT EXISTS 'RECEIVED';

-- AlterTable
ALTER TABLE "ChannelConfig" ADD COLUMN     "verifiedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "conversationId" UUID,
ADD COLUMN     "direction" "MessageDirection" NOT NULL DEFAULT 'OUTBOUND';

-- CreateTable
CREATE TABLE "Conversation" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "channel" "ConsentChannel" NOT NULL,
    "status" "ConversationStatus" NOT NULL DEFAULT 'OPEN',
    "assignedUserId" UUID,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastInboundAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Conversation_organisationId_status_lastMessageAt_idx" ON "Conversation"("organisationId", "status", "lastMessageAt");

-- CreateIndex
CREATE INDEX "Conversation_organisationId_assignedUserId_status_idx" ON "Conversation"("organisationId", "assignedUserId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_organisationId_id_key" ON "Conversation"("organisationId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_organisationId_customerId_channel_key" ON "Conversation"("organisationId", "customerId", "channel");

-- CreateIndex
CREATE INDEX "Message_organisationId_conversationId_createdAt_idx" ON "Message"("organisationId", "conversationId", "createdAt");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_organisationId_conversationId_fkey" FOREIGN KEY ("organisationId", "conversationId") REFERENCES "Conversation"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_organisationId_customerId_fkey" FOREIGN KEY ("organisationId", "customerId") REFERENCES "Customer"("organisationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_assignedUserId_fkey" FOREIGN KEY ("assignedUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Tenant isolation, as for every organisation-owned table.
ALTER TABLE "Conversation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Conversation" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "Conversation" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());

-- A WhatsApp phone-number ID can be verified by only one active workspace at a time, so inbound
-- messages (routed by phone-number ID) can reach only the business Meta confirmed controls it.
CREATE UNIQUE INDEX "ChannelConfig_one_verified_whatsapp_number" ON "ChannelConfig"("sender") WHERE "channel" = 'WHATSAPP' AND "active" AND "verifiedAt" IS NOT NULL;
