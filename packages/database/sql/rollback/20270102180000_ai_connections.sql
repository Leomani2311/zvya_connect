-- Rollback for 20270102180000_ai_connections. Deletes every business's saved AI keys and AI settings;
-- businesses fall back to having no AI reply suggestions.
BEGIN;
DROP TABLE IF EXISTS "AiSettings";
DROP TABLE IF EXISTS "AiProviderKey";
DROP TYPE IF EXISTS "AiProvider";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270102180000_ai_connections';
COMMIT;
