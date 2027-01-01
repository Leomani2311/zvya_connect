-- CreateEnum
CREATE TYPE "PaymentOrderPurpose" AS ENUM ('NEW', 'RENEWAL');

-- CreateEnum
CREATE TYPE "PaymentOrderStatus" AS ENUM ('CREATED', 'FAILED', 'PAID', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentMode" AS ENUM ('TEST', 'LIVE');

-- AlterEnum
ALTER TYPE "SubscriptionSource" ADD VALUE 'ONLINE';

-- CreateTable
CREATE TABLE "PaymentOrder" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "orderId" VARCHAR(45) NOT NULL,
    "purpose" "PaymentOrderPurpose" NOT NULL,
    "status" "PaymentOrderStatus" NOT NULL DEFAULT 'CREATED',
    "mode" "PaymentMode" NOT NULL,
    "interval" "PriceInterval" NOT NULL,
    "lines" JSONB NOT NULL,
    "netPaise" INTEGER NOT NULL,
    "gstPaise" INTEGER NOT NULL,
    "totalPaise" INTEGER NOT NULL,
    "gstRateBasisPoints" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "subscriptionId" UUID,
    "customerPhone" VARCHAR(16) NOT NULL,
    "cfOrderId" VARCHAR(64),
    "paymentSessionId" VARCHAR(400),
    "cfPaymentId" VARCHAR(64),
    "paidAt" TIMESTAMP(3),
    "appliedAt" TIMESTAMP(3),
    "problem" VARCHAR(500),
    "createdByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentEvent" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "eventKey" VARCHAR(128) NOT NULL,
    "type" VARCHAR(60) NOT NULL,
    "orderId" VARCHAR(45),
    "cfPaymentId" VARCHAR(64),
    "paymentStatus" VARCHAR(30),
    "outcome" VARCHAR(60) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentOrder_orderId_key" ON "PaymentOrder"("orderId");

-- CreateIndex
CREATE INDEX "PaymentOrder_organisationId_createdAt_idx" ON "PaymentOrder"("organisationId", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentOrder_status_createdAt_idx" ON "PaymentOrder"("status", "createdAt");

-- CreateIndex
CREATE INDEX "PaymentEvent_orderId_idx" ON "PaymentEvent"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentEvent_provider_eventKey_key" ON "PaymentEvent"("provider", "eventKey");

-- AddForeignKey
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Subscriptions paid online carry a billing interval, like manual ones ----------
-- (Compared as text: a new enum value cannot be used as a literal in the transaction adding it.)
ALTER TABLE "Subscription" DROP CONSTRAINT "Subscription_interval";
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_interval" CHECK (("source"::text IN ('MANUAL', 'ONLINE')) = ("interval" IS NOT NULL));

-- ---------- Orders: fixed amounts, sane values ----------
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_order_id" CHECK ("orderId" ~ '^[A-Za-z0-9_-]{3,45}$');
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_amounts" CHECK ("netPaise" >= 0 AND "gstPaise" >= 0 AND "totalPaise" = "netPaise" + "gstPaise" AND "totalPaise" >= 100);
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_currency" CHECK ("currency" = 'INR');
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_gst" CHECK ("gstRateBasisPoints" BETWEEN 0 AND 5000);
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_phone" CHECK ("customerPhone" ~ '^\+?[0-9]{10,15}$');
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_paid" CHECK (("status" = 'PAID') = ("paidAt" IS NOT NULL));
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_applied" CHECK ("appliedAt" IS NULL OR "status" = 'PAID');
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_renewal" CHECK ("purpose" <> 'RENEWAL' OR "subscriptionId" IS NOT NULL);

-- What an order buys and costs never changes; its status only moves forward; a paid order is
-- applied at most once; nothing is deleted.
--   CREATED -> FAILED | PAID | EXPIRED | CANCELLED
--   FAILED  -> PAID | EXPIRED | CANCELLED (another attempt on the same order can succeed)
--   PAID, EXPIRED, CANCELLED: final
CREATE OR REPLACE FUNCTION zyva_payment_order_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment order % cannot be deleted', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF ROW(NEW."organisationId", NEW."orderId", NEW."purpose", NEW."mode", NEW."interval", NEW."lines", NEW."netPaise", NEW."gstPaise", NEW."totalPaise", NEW."gstRateBasisPoints", NEW."currency", NEW."customerPhone", NEW."createdByUserId", NEW."createdAt")
     IS DISTINCT FROM ROW(OLD."organisationId", OLD."orderId", OLD."purpose", OLD."mode", OLD."interval", OLD."lines", OLD."netPaise", OLD."gstPaise", OLD."totalPaise", OLD."gstRateBasisPoints", OLD."currency", OLD."customerPhone", OLD."createdByUserId", OLD."createdAt") THEN
    RAISE EXCEPTION 'payment order %: what it buys and costs never changes', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD."cfOrderId" IS NOT NULL AND NEW."cfOrderId" IS DISTINCT FROM OLD."cfOrderId")
     OR (OLD."cfPaymentId" IS NOT NULL AND NEW."cfPaymentId" IS DISTINCT FROM OLD."cfPaymentId")
     OR (OLD."paidAt" IS NOT NULL AND NEW."paidAt" IS DISTINCT FROM OLD."paidAt")
     OR (OLD."appliedAt" IS NOT NULL AND NEW."appliedAt" IS DISTINCT FROM OLD."appliedAt")
     OR (OLD."subscriptionId" IS NOT NULL AND NEW."subscriptionId" IS DISTINCT FROM OLD."subscriptionId") THEN
    RAISE EXCEPTION 'payment order %: Cashfree ids, payment and application are set once', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" <> OLD."status" AND NOT (
       (OLD."status" = 'CREATED' AND NEW."status" IN ('FAILED', 'PAID', 'EXPIRED', 'CANCELLED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" IN ('PAID', 'EXPIRED', 'CANCELLED'))) THEN
    RAISE EXCEPTION 'payment order %: % cannot change to %', OLD."id", OLD."status", NEW."status" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zyva_payment_order_rules BEFORE UPDATE OR DELETE ON "PaymentOrder" FOR EACH ROW EXECUTE FUNCTION zyva_payment_order_rules();

-- Webhooks received are evidence: append-only, like the audit logs.
CREATE TRIGGER zyva_append_only BEFORE UPDATE OR DELETE ON "PaymentEvent" FOR EACH ROW EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only_truncate BEFORE TRUNCATE ON "PaymentEvent" FOR EACH STATEMENT EXECUTE FUNCTION zyva_append_only();

-- ---------- Row-level security ----------
-- An organisation reads its own orders (its payment history); only the server, in the system
-- context, creates and moves them. Webhook events are platform-only.
ALTER TABLE "PaymentOrder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentOrder" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON "PaymentOrder" FOR SELECT USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
CREATE POLICY platform_only ON "PaymentOrder" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());
ALTER TABLE "PaymentEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PaymentEvent" FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON "PaymentEvent" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());

-- The start-up self-check now covers payments.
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
                           'Subscription', 'SubscriptionItem', 'SubscriptionChange', 'PaymentOrder', 'PaymentEvent')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange'), ('SubscriptionChange'), ('PaymentEvent')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
