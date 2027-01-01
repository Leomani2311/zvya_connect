-- Rollback for 20270102090000_customer_feedback. Deletes feedback settings, requests and answers.
-- Emails already sent stay in Message; follow-ups made from low ratings stay.
BEGIN;
DROP TABLE IF EXISTS "FeedbackRequest";
DROP TABLE IF EXISTS "FeedbackSettings";
DROP TYPE IF EXISTS "FeedbackStatus";
DROP TYPE IF EXISTS "FeedbackTrigger";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20270102090000_customer_feedback';
COMMIT;
