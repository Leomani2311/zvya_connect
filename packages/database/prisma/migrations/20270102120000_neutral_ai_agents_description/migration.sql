-- Shared catalogue text must not assume an industry: the AI Agents module description said
-- "never give clinical advice". Only the seeded wording is replaced, so a description already edited
-- in Super Admin is left alone. The agents' forbidden list (clinical_advice and the rest) is unchanged.
-- PlatformModule is platform-only under RLS: with role separation the owner acts as zyva_system
-- (docs/DATABASE_ROLES.md), otherwise the bypass setting applies; both last only for this statement.
-- Data only; rollback: sql/rollback/20270102120000_neutral_ai_agents_description.sql
DO $$
BEGIN
  IF to_regprocedure('zyva_role_separation()') IS NOT NULL THEN
    EXECUTE 'SET LOCAL ROLE zyva_system';
  ELSE
    PERFORM set_config('app.rls_bypass', 'on', true);
  END IF;
  UPDATE "PlatformModule"
  SET "description" = 'Assistants that draft replies and suggest next steps for staff to approve. They never act on their own and never give professional advice.', "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
  WHERE "key" = 'ai_agents' AND "description" = 'Assistants that draft replies and suggest next steps for staff to approve. They never act on their own and never give clinical advice.';
END $$;
