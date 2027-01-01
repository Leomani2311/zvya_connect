-- Rollback of 20270101143139_company_knowledge_feature. Run before rolling back 20270101141543_company_knowledge.
BEGIN;
SET LOCAL app.rls_bypass = 'on';
-- With role separation on, also: SET LOCAL ROLE zyva_system;
UPDATE "PlatformModule" SET "featureKeys" = array_remove("featureKeys", 'companyKnowledge') WHERE "key" = 'communication';
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270101143139_company_knowledge_feature';
COMMIT;
