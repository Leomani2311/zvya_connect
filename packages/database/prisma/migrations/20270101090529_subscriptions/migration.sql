-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "SubscriptionSource" AS ENUM ('TRIAL', 'COMPLIMENTARY', 'MANUAL');

-- CreateTable
CREATE TABLE "Subscription" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "status" "SubscriptionStatus" NOT NULL,
    "source" "SubscriptionSource" NOT NULL,
    "interval" "PriceInterval",
    "currentPeriodStart" TIMESTAMP(3) NOT NULL,
    "currentPeriodEnd" TIMESTAMP(3),
    "trialEndsAt" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "endedAt" TIMESTAMP(3),
    "createdByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionItem" (
    "id" UUID NOT NULL,
    "subscriptionId" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "versionId" UUID NOT NULL,
    "kind" "CatalogueKind" NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "priceId" UUID,
    "unitAmountPaise" INTEGER NOT NULL DEFAULT 0,
    "taxInclusive" BOOLEAN NOT NULL DEFAULT false,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "SubscriptionItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionChange" (
    "id" UUID NOT NULL,
    "subscriptionId" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "action" VARCHAR(40) NOT NULL,
    "fromStatus" "SubscriptionStatus",
    "toStatus" "SubscriptionStatus",
    "reason" VARCHAR(500) NOT NULL,
    "actorUserId" UUID,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Subscription_organisationId_status_idx" ON "Subscription"("organisationId", "status");

-- CreateIndex
CREATE INDEX "SubscriptionItem_subscriptionId_idx" ON "SubscriptionItem"("subscriptionId");

-- CreateIndex
CREATE INDEX "SubscriptionItem_organisationId_idx" ON "SubscriptionItem"("organisationId");

-- CreateIndex
CREATE INDEX "SubscriptionChange_subscriptionId_createdAt_idx" ON "SubscriptionChange"("subscriptionId", "createdAt");

-- CreateIndex
CREATE INDEX "SubscriptionChange_organisationId_createdAt_idx" ON "SubscriptionChange"("organisationId", "createdAt");

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionItem" ADD CONSTRAINT "SubscriptionItem_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionItem" ADD CONSTRAINT "SubscriptionItem_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "CatalogueItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionItem" ADD CONSTRAINT "SubscriptionItem_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "CatalogueVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT "SubscriptionChange_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Rules the application also checks, kept by the database too ----------
-- At most one live subscription per organisation, and one current plan per subscription.
CREATE UNIQUE INDEX "Subscription_one_live" ON "Subscription"("organisationId") WHERE "status" IN ('TRIALING', 'ACTIVE', 'PAST_DUE');
CREATE UNIQUE INDEX "SubscriptionItem_one_plan" ON "SubscriptionItem"("subscriptionId") WHERE "kind" = 'PLAN' AND "removedAt" IS NULL;
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_period" CHECK ("currentPeriodEnd" IS NULL OR "currentPeriodEnd" > "currentPeriodStart");
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_interval" CHECK (("source" = 'MANUAL') = ("interval" IS NOT NULL));
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_trial" CHECK (("source" = 'TRIAL') = ("trialEndsAt" IS NOT NULL));
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_ended" CHECK (("status" IN ('CANCELLED', 'EXPIRED')) = ("endedAt" IS NOT NULL));
ALTER TABLE "SubscriptionItem" ADD CONSTRAINT "SubscriptionItem_quantity" CHECK ("quantity" BETWEEN 1 AND 10000);
ALTER TABLE "SubscriptionItem" ADD CONSTRAINT "SubscriptionItem_amount" CHECK ("unitAmountPaise" >= 0);
ALTER TABLE "SubscriptionChange" ADD CONSTRAINT "SubscriptionChange_reason" CHECK (length("reason") >= 3);

-- ---------- Status changes follow the state machine ----------
--   TRIALING -> ACTIVE | EXPIRED | CANCELLED
--   ACTIVE   -> PAST_DUE | EXPIRED | CANCELLED
--   PAST_DUE -> ACTIVE | EXPIRED | CANCELLED
--   CANCELLED, EXPIRED: final (a new subscription starts instead)
-- A subscription never moves to another organisation, and never changes how it came about.
CREATE OR REPLACE FUNCTION zyva_subscription_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'subscription % cannot be deleted: cancel it instead', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."organisationId" <> OLD."organisationId" OR NEW."source" <> OLD."source" OR NEW."createdAt" <> OLD."createdAt" THEN
    RAISE EXCEPTION 'subscription %: organisation, source and creation time never change', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" <> OLD."status" AND NOT (
       (OLD."status" = 'TRIALING' AND NEW."status" IN ('ACTIVE', 'EXPIRED', 'CANCELLED'))
    OR (OLD."status" = 'ACTIVE' AND NEW."status" IN ('PAST_DUE', 'EXPIRED', 'CANCELLED'))
    OR (OLD."status" = 'PAST_DUE' AND NEW."status" IN ('ACTIVE', 'EXPIRED', 'CANCELLED'))) THEN
    RAISE EXCEPTION 'subscription %: % cannot change to %', OLD."id", OLD."status", NEW."status" USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" IN ('CANCELLED', 'EXPIRED') AND ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
    RAISE EXCEPTION 'subscription % has ended and cannot be changed', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zyva_subscription_rules BEFORE UPDATE OR DELETE ON "Subscription" FOR EACH ROW EXECUTE FUNCTION zyva_subscription_rules();

-- ---------- A subscribed item is a record of a sale: only its removal can be set, once ----------
CREATE OR REPLACE FUNCTION zyva_subscription_item_rules() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A subscription the caller cannot see (row-level security) is left to the policies and the
    -- foreign key; only a visible mismatch is refused here.
    SELECT "organisationId" INTO owner FROM "Subscription" WHERE "id" = NEW."subscriptionId";
    IF owner IS NOT NULL AND owner <> NEW."organisationId" THEN
      RAISE EXCEPTION 'subscription item: organisation does not match its subscription' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'subscription item % cannot be deleted: remove it instead', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."removedAt" IS NOT NULL OR NEW."removedAt" IS NULL
     OR (ROW(NEW."subscriptionId", NEW."organisationId", NEW."itemId", NEW."versionId", NEW."kind", NEW."code", NEW."name", NEW."quantity", NEW."priceId", NEW."unitAmountPaise", NEW."taxInclusive", NEW."addedAt")
         IS DISTINCT FROM ROW(OLD."subscriptionId", OLD."organisationId", OLD."itemId", OLD."versionId", OLD."kind", OLD."code", OLD."name", OLD."quantity", OLD."priceId", OLD."unitAmountPaise", OLD."taxInclusive", OLD."addedAt")) THEN
    RAISE EXCEPTION 'subscription item % cannot be changed: only removed, once', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zyva_subscription_item_rules BEFORE INSERT OR UPDATE OR DELETE ON "SubscriptionItem" FOR EACH ROW EXECUTE FUNCTION zyva_subscription_item_rules();

-- ---------- The change log is evidence: append-only, like the audit logs ----------
CREATE TRIGGER zyva_append_only BEFORE UPDATE OR DELETE ON "SubscriptionChange" FOR EACH ROW EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only_truncate BEFORE TRUNCATE ON "SubscriptionChange" FOR EACH STATEMENT EXECUTE FUNCTION zyva_append_only();

-- ---------- Row-level security ----------
-- An organisation reads its own subscription and items (its plan page, later); only the admin
-- console writes. The change log, with admins' reasons, is admin-only.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['Subscription', 'SubscriptionItem'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_read ON %I FOR SELECT USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation())', t);
    EXECUTE format('CREATE POLICY platform_only ON %I USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass())', t);
  END LOOP;
END $$;
ALTER TABLE "SubscriptionChange" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SubscriptionChange" FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON "SubscriptionChange" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());

-- The start-up self-check now covers subscriptions and the change log's append-only trigger.
CREATE OR REPLACE FUNCTION zyva_rls_report() RETURNS TABLE (problem text)
  LANGUAGE sql STABLE
  AS $$
    WITH tenant_tables AS (
      SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity, c.relowner
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')
        AND (c.relname IN ('Organisation', 'Membership', 'PlatformAdmin', 'PlatformRole', 'PlatformAuditLog', 'LoginEvent', 'Plan', 'PlatformSetting',
                           'Industry', 'BusinessCategory', 'BusinessSizeProfile', 'PlatformModule', 'BusinessTemplate', 'BusinessTemplateVersion', 'OnboardingSession',
                           'PlatformAdminScope', 'PlatformAdminInvitation', 'OrganisationStatusChange', 'OrganisationNote', 'OrganisationLimitOverride',
                           'CatalogueItem', 'CatalogueVersion', 'CataloguePrice', 'CatalogueDiscount',
                           'Subscription', 'SubscriptionItem', 'SubscriptionChange')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange'), ('SubscriptionChange')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
