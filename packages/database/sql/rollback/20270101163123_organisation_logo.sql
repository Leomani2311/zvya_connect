-- Rollback for 20270101163123_organisation_logo. Deletes every uploaded logo: export them first
-- (SELECT "organisationId", "contentType", encode("data", 'base64') FROM "OrganisationLogo") if they must be kept.
BEGIN;
DROP TABLE IF EXISTS "OrganisationLogo";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270101163123_organisation_logo';
COMMIT;
