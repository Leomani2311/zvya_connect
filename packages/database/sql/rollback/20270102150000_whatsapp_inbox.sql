-- Rollback for 20270102150000_whatsapp_inbox. Deletes Inbox conversations and every inbound
-- (customer) message; outbound messages stay. The RECEIVED value stays in the MessageStatus enum
-- (Postgres cannot drop an enum value) and is unused afterwards.
BEGIN;
DO $$ BEGIN IF to_regprocedure('zyva_role_separation()') IS NOT NULL THEN EXECUTE 'SET LOCAL ROLE zyva_system'; ELSE PERFORM set_config('app.rls_bypass','on',true); END IF;
  DELETE FROM "Message" WHERE "direction" = 'INBOUND';
END $$;
DROP INDEX IF EXISTS "ChannelConfig_one_verified_whatsapp_number";
ALTER TABLE "Message" DROP CONSTRAINT IF EXISTS "Message_organisationId_conversationId_fkey";
DROP INDEX IF EXISTS "Message_organisationId_conversationId_createdAt_idx";
ALTER TABLE "Message" DROP COLUMN IF EXISTS "conversationId", DROP COLUMN IF EXISTS "direction";
DROP TABLE IF EXISTS "Conversation";
DROP TYPE IF EXISTS "ConversationStatus";
DROP TYPE IF EXISTS "MessageDirection";
ALTER TABLE "ChannelConfig" DROP COLUMN IF EXISTS "verifiedAt";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270102150000_whatsapp_inbox';
COMMIT;
