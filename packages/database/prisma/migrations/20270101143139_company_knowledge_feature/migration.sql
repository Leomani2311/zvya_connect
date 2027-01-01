-- Company knowledge belongs to the Customer Communication module (it fills message placeholders and
-- drafts templates), so organisations whose plan or template includes that module get it.
-- PlatformModule is platform-only under RLS: with role separation the owner acts as zyva_system
-- (docs/DATABASE_ROLES.md), otherwise the bypass setting applies. Both last only for this statement.
DO $$
BEGIN
  IF to_regprocedure('zyva_role_separation()') IS NOT NULL THEN
    EXECUTE 'SET LOCAL ROLE zyva_system';
  ELSE
    PERFORM set_config('app.rls_bypass', 'on', true);
  END IF;
  UPDATE "PlatformModule"
  SET "featureKeys" = array_append("featureKeys", 'companyKnowledge'), "updatedAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
  WHERE "key" = 'communication' AND NOT ('companyKnowledge' = ANY("featureKeys"));
END $$;
