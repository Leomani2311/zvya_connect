-- Rollback for 20270101200000_prospecting. Deletes every prospect list, prospect and Maps key.
-- Leads created from prospects stay (they're ordinary leads with source "Google Maps").
BEGIN;
DROP TABLE IF EXISTS "Prospect";
DROP TABLE IF EXISTS "ProspectList";
DROP TABLE IF EXISTS "PlacesConnection";
DROP TYPE IF EXISTS "ProspectStatus";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270101200000_prospecting';
COMMIT;
