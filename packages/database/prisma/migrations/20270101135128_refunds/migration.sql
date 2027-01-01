-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "Refund" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "paymentOrderId" UUID NOT NULL,
    "refundId" VARCHAR(40) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "mode" "PaymentMode",
    "amountPaise" INTEGER NOT NULL,
    "netPaise" INTEGER NOT NULL,
    "gstPaise" INTEGER NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "reference" VARCHAR(100),
    "endSubscription" BOOLEAN NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'PENDING',
    "cfRefundId" VARCHAR(64),
    "providerStatus" VARCHAR(30),
    "statusDescription" VARCHAR(300),
    "requestedByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreditNote" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "refundId" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "number" VARCHAR(16) NOT NULL,
    "financialYear" VARCHAR(7) NOT NULL,
    "sequence" INTEGER NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" VARCHAR(500) NOT NULL,
    "seller" JSONB NOT NULL,
    "buyer" JSONB NOT NULL,
    "placeOfSupply" VARCHAR(2) NOT NULL,
    "taxSplit" "InvoiceTaxSplit" NOT NULL,
    "lines" JSONB NOT NULL,
    "taxablePaise" INTEGER NOT NULL,
    "cgstPaise" INTEGER NOT NULL,
    "sgstPaise" INTEGER NOT NULL,
    "igstPaise" INTEGER NOT NULL,
    "totalPaise" INTEGER NOT NULL,
    "gstRateBasisPoints" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',

    CONSTRAINT "CreditNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreditNoteSequence" (
    "financialYear" VARCHAR(7) NOT NULL,
    "prefix" VARCHAR(4) NOT NULL,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CreditNoteSequence_pkey" PRIMARY KEY ("financialYear")
);

-- CreateIndex
CREATE UNIQUE INDEX "Refund_refundId_key" ON "Refund"("refundId");

-- CreateIndex
CREATE INDEX "Refund_paymentOrderId_idx" ON "Refund"("paymentOrderId");

-- CreateIndex
CREATE INDEX "Refund_organisationId_createdAt_idx" ON "Refund"("organisationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_refundId_key" ON "CreditNote"("refundId");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_number_key" ON "CreditNote"("number");

-- CreateIndex
CREATE INDEX "CreditNote_organisationId_issuedAt_idx" ON "CreditNote"("organisationId", "issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_financialYear_sequence_key" ON "CreditNote"("financialYear", "sequence");

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Sane values ----------
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_amounts" CHECK ("amountPaise" >= 100 AND "netPaise" >= 0 AND "gstPaise" >= 0 AND "amountPaise" = "netPaise" + "gstPaise");
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_id" CHECK ("refundId" ~ '^[A-Za-z0-9_-]{3,40}$');
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_reason" CHECK (length(trim("reason")) >= 5);
-- Cashfree refunds have a mode and no reference; recorded ones a reference (at least 3 characters) and no Cashfree ids.
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_method" CHECK (
  ("method" = 'CASHFREE' AND "mode" IS NOT NULL AND "reference" IS NULL)
  OR ("method" = 'MANUAL' AND "mode" IS NULL AND length(trim("reference")) >= 3 AND "cfRefundId" IS NULL));
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_completed" CHECK (("status" = 'SUCCEEDED') = ("completedAt" IS NOT NULL) OR ("status" = 'FAILED' AND "completedAt" IS NULL));

ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_year" CHECK ("financialYear" ~ '^[0-9]{4}-[0-9]{2}$' AND "sequence" >= 1);
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_amounts" CHECK (
  "taxablePaise" >= 0 AND "cgstPaise" >= 0 AND "sgstPaise" >= 0 AND "igstPaise" >= 0
  AND "totalPaise" = "taxablePaise" + "cgstPaise" + "sgstPaise" + "igstPaise"
  AND (("taxSplit" = 'IGST' AND "cgstPaise" = 0 AND "sgstPaise" = 0) OR ("taxSplit" = 'CGST_SGST' AND "igstPaise" = 0)));
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_currency" CHECK ("currency" = 'INR');
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_place" CHECK ("placeOfSupply" ~ '^[0-9]{2}$');
ALTER TABLE "CreditNoteSequence" ADD CONSTRAINT "CreditNoteSequence_values" CHECK ("financialYear" ~ '^[0-9]{4}-[0-9]{2}$' AND "prefix" ~ '^[A-Z0-9]{1,4}$' AND "lastNumber" >= 0);

-- ---------- A refund: only of a paid payment, of the same organisation and method, never more than was paid ----------
CREATE OR REPLACE FUNCTION zyva_refund_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o "PaymentOrder"%ROWTYPE;
  taken integer;
BEGIN
  -- Only the platform writes refunds: anything else is refused by row-level security, after this.
  IF NOT zyva_rls_bypass() THEN
    RETURN NEW;
  END IF;
  -- Locks the payment, so two refunds of it are checked one after the other.
  SELECT * INTO o FROM "PaymentOrder" WHERE "id" = NEW."paymentOrderId" FOR UPDATE;
  IF NOT FOUND OR o."organisationId" <> NEW."organisationId" THEN
    RAISE EXCEPTION 'refund %: unknown payment', NEW."refundId" USING ERRCODE = 'check_violation';
  END IF;
  IF o."status" <> 'PAID' THEN
    RAISE EXCEPTION 'refund %: only a paid payment can be refunded', NEW."refundId" USING ERRCODE = 'check_violation';
  END IF;
  IF o."method" <> NEW."method" OR o."mode" IS DISTINCT FROM NEW."mode" THEN
    RAISE EXCEPTION 'refund %: refunded the way it was paid', NEW."refundId" USING ERRCODE = 'check_violation';
  END IF;
  SELECT COALESCE(sum("amountPaise"), 0) INTO taken FROM "Refund" WHERE "paymentOrderId" = o."id" AND "status" <> 'FAILED';
  IF taken + NEW."amountPaise" > o."totalPaise" THEN
    RAISE EXCEPTION 'refund %: more than the payment (% of % paise already refunded)', NEW."refundId", taken, o."totalPaise" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zyva_refund_insert BEFORE INSERT ON "Refund" FOR EACH ROW EXECUTE FUNCTION zyva_refund_insert();

-- What a refund is never changes; its status moves once, from PENDING.
CREATE OR REPLACE FUNCTION zyva_refund_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'refund % cannot be deleted', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF ROW(NEW."organisationId", NEW."paymentOrderId", NEW."refundId", NEW."method", NEW."mode", NEW."amountPaise", NEW."netPaise", NEW."gstPaise", NEW."reason", NEW."reference", NEW."endSubscription", NEW."requestedByUserId", NEW."createdAt")
     IS DISTINCT FROM ROW(OLD."organisationId", OLD."paymentOrderId", OLD."refundId", OLD."method", OLD."mode", OLD."amountPaise", OLD."netPaise", OLD."gstPaise", OLD."reason", OLD."reference", OLD."endSubscription", OLD."requestedByUserId", OLD."createdAt") THEN
    RAISE EXCEPTION 'refund %: what it returns never changes', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD."cfRefundId" IS NOT NULL AND NEW."cfRefundId" IS DISTINCT FROM OLD."cfRefundId")
     OR (OLD."completedAt" IS NOT NULL AND NEW."completedAt" IS DISTINCT FROM OLD."completedAt") THEN
    RAISE EXCEPTION 'refund %: Cashfree id and completion are set once', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" <> OLD."status" AND OLD."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'refund %: % is final', OLD."id", OLD."status" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zyva_refund_rules BEFORE UPDATE OR DELETE ON "Refund" FOR EACH ROW EXECUTE FUNCTION zyva_refund_rules();
CREATE INDEX "Refund_pending" ON "Refund" ("createdAt") WHERE "status" = 'PENDING';

-- ---------- A credit note is final: append-only ----------
CREATE TRIGGER zyva_append_only BEFORE UPDATE OR DELETE ON "CreditNote" FOR EACH ROW EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only_truncate BEFORE TRUNCATE ON "CreditNote" FOR EACH STATEMENT EXECUTE FUNCTION zyva_append_only();

-- ---------- Row-level security: organisations read their own; only the platform writes ----------
ALTER TABLE "Refund" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Refund" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON "Refund" FOR SELECT USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
CREATE POLICY platform_only ON "Refund" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());
ALTER TABLE "CreditNote" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CreditNote" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON "CreditNote" FOR SELECT USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
CREATE POLICY platform_only ON "CreditNote" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());
ALTER TABLE "CreditNoteSequence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CreditNoteSequence" FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON "CreditNoteSequence" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());

-- ---------- The self-check knows the new tables ----------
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
                           'Subscription', 'SubscriptionItem', 'SubscriptionChange', 'PaymentOrder', 'PaymentEvent', 'InvoiceSequence', 'CreditNoteSequence')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange'), ('SubscriptionChange'), ('PaymentEvent'), ('Invoice'), ('CreditNote')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
