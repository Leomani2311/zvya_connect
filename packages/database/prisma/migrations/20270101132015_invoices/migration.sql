-- CreateEnum
CREATE TYPE "InvoiceTaxSplit" AS ENUM ('CGST_SGST', 'IGST');

-- CreateTable
CREATE TABLE "BillingProfile" (
    "organisationId" UUID NOT NULL,
    "legalName" VARCHAR(200) NOT NULL,
    "gstin" VARCHAR(15),
    "addressLine1" VARCHAR(200) NOT NULL,
    "addressLine2" VARCHAR(200),
    "city" VARCHAR(100) NOT NULL,
    "stateCode" VARCHAR(2) NOT NULL,
    "postalCode" VARCHAR(6) NOT NULL,
    "updatedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BillingProfile_pkey" PRIMARY KEY ("organisationId")
);

-- CreateTable
CREATE TABLE "Invoice" (
    "id" UUID NOT NULL,
    "organisationId" UUID NOT NULL,
    "paymentOrderId" UUID NOT NULL,
    "number" VARCHAR(16) NOT NULL,
    "financialYear" VARCHAR(7) NOT NULL,
    "sequence" INTEGER NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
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

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvoiceSequence" (
    "financialYear" VARCHAR(7) NOT NULL,
    "prefix" VARCHAR(4) NOT NULL,
    "lastNumber" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InvoiceSequence_pkey" PRIMARY KEY ("financialYear")
);

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_paymentOrderId_key" ON "Invoice"("paymentOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_number_key" ON "Invoice"("number");

-- CreateIndex
CREATE INDEX "Invoice_organisationId_issuedAt_idx" ON "Invoice"("organisationId", "issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_financialYear_sequence_key" ON "Invoice"("financialYear", "sequence");

-- AddForeignKey
ALTER TABLE "BillingProfile" ADD CONSTRAINT "BillingProfile_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "Organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_paymentOrderId_fkey" FOREIGN KEY ("paymentOrderId") REFERENCES "PaymentOrder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Sane values ----------
ALTER TABLE "BillingProfile" ADD CONSTRAINT "BillingProfile_state" CHECK ("stateCode" ~ '^[0-9]{2}$');
ALTER TABLE "BillingProfile" ADD CONSTRAINT "BillingProfile_postal" CHECK ("postalCode" ~ '^[1-9][0-9]{5}$');
-- A GSTIN starts with the state code of the registration.
ALTER TABLE "BillingProfile" ADD CONSTRAINT "BillingProfile_gstin" CHECK ("gstin" IS NULL OR ("gstin" ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' AND left("gstin", 2) = "stateCode"));

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_year" CHECK ("financialYear" ~ '^[0-9]{4}-[0-9]{2}$' AND "sequence" >= 1);
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_amounts" CHECK (
  "taxablePaise" >= 0 AND "cgstPaise" >= 0 AND "sgstPaise" >= 0 AND "igstPaise" >= 0
  AND "totalPaise" = "taxablePaise" + "cgstPaise" + "sgstPaise" + "igstPaise"
  AND (("taxSplit" = 'IGST' AND "cgstPaise" = 0 AND "sgstPaise" = 0) OR ("taxSplit" = 'CGST_SGST' AND "igstPaise" = 0)));
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_currency" CHECK ("currency" = 'INR');
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_place" CHECK ("placeOfSupply" ~ '^[0-9]{2}$');
ALTER TABLE "InvoiceSequence" ADD CONSTRAINT "InvoiceSequence_values" CHECK ("financialYear" ~ '^[0-9]{4}-[0-9]{2}$' AND "prefix" ~ '^[A-Z0-9]{1,4}$' AND "lastNumber" >= 0);

-- ---------- An issued invoice is final: append-only ----------
CREATE TRIGGER zyva_append_only BEFORE UPDATE OR DELETE ON "Invoice" FOR EACH ROW EXECUTE FUNCTION zyva_append_only();
CREATE TRIGGER zyva_append_only_truncate BEFORE TRUNCATE ON "Invoice" FOR EACH STATEMENT EXECUTE FUNCTION zyva_append_only();

-- ---------- Row-level security ----------
-- Billing details: the organisation reads and edits its own. Invoices: it reads its own; only the
-- platform issues them. The numbering is platform only.
ALTER TABLE "BillingProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "BillingProfile" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "BillingProfile" USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation()) WITH CHECK (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
ALTER TABLE "Invoice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Invoice" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON "Invoice" FOR SELECT USING (zyva_rls_bypass() OR "organisationId" = zyva_current_organisation());
CREATE POLICY platform_only ON "Invoice" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());
ALTER TABLE "InvoiceSequence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "InvoiceSequence" FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_only ON "InvoiceSequence" USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass());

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
                           'Subscription', 'SubscriptionItem', 'SubscriptionChange', 'PaymentOrder', 'PaymentEvent', 'InvoiceSequence')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange'), ('SubscriptionChange'), ('PaymentEvent'), ('Invoice')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
