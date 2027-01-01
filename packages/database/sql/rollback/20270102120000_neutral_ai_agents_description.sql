-- Rollback for 20270102120000_neutral_ai_agents_description: restores the seeded wording (only if the
-- neutral text is still in place) and removes the migration record.
BEGIN;
DO $$
BEGIN
  IF to_regprocedure('zyva_role_separation()') IS NOT NULL THEN
    EXECUTE 'SET LOCAL ROLE zyva_system';
  ELSE
    PERFORM set_config('app.rls_bypass', 'on', true);
  END IF;
  UPDATE "PlatformModule"
  SET "description" = 'Assistants that draft replies and suggest next steps for staff to approve. They never act on their own and never give clinical advice.', "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
  WHERE "key" = 'ai_agents' AND "description" = 'Assistants that draft replies and suggest next steps for staff to approve. They never act on their own and never give professional advice.';
END $$;
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270102120000_neutral_ai_agents_description';
COMMIT;
