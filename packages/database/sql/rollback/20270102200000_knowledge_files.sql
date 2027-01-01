-- Rollback for 20270102200000_knowledge_files. Removes the file records (names, extracted text).
-- The files themselves stay in the object storage bucket under orgs/<organisationId>/knowledge/:
-- delete them there if they should go too (list the keys first: SELECT "storageKey" FROM "KnowledgeFile").
BEGIN;
DROP TABLE IF EXISTS "KnowledgeFile";
DROP TYPE IF EXISTS "KnowledgeFileKind";
DROP TYPE IF EXISTS "KnowledgeFileText";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270102200000_knowledge_files';
COMMIT;
