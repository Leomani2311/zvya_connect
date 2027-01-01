-- CreateEnum
CREATE TYPE "CatalogueKind" AS ENUM ('PLAN', 'MODULE', 'BUNDLE', 'ADDON');

-- CreateEnum
CREATE TYPE "CatalogueStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "CatalogueVersionStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'RETIRED');

-- CreateEnum
CREATE TYPE "PriceInterval" AS ENUM ('MONTHLY', 'ANNUAL');

-- CreateEnum
CREATE TYPE "DiscountKind" AS ENUM ('PERCENT', 'FIXED');

-- CreateTable
CREATE TABLE "CatalogueItem" (
    "id" UUID NOT NULL,
    "kind" "CatalogueKind" NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "description" VARCHAR(400) NOT NULL DEFAULT '',
    "status" "CatalogueStatus" NOT NULL DEFAULT 'DRAFT',
    "placeholder" BOOLEAN NOT NULL DEFAULT false,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CatalogueItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogueVersion" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "CatalogueVersionStatus" NOT NULL DEFAULT 'DRAFT',
    "contents" JSONB NOT NULL DEFAULT '{}',
    "publishedAt" TIMESTAMP(3),
    "publishedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CatalogueVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CataloguePrice" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'INR',
    "interval" "PriceInterval" NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "taxInclusive" BOOLEAN NOT NULL DEFAULT false,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3),
    "createdByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CataloguePrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogueDiscount" (
    "id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "kind" "DiscountKind" NOT NULL,
    "value" INTEGER NOT NULL,
    "appliesTo" TEXT[],
    "validFrom" TIMESTAMP(3) NOT NULL,
    "validTo" TIMESTAMP(3),
    "maxRedemptions" INTEGER,
    "status" "CatalogueStatus" NOT NULL DEFAULT 'DRAFT',
    "placeholder" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CatalogueDiscount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CatalogueItem_code_key" ON "CatalogueItem"("code");

-- CreateIndex
CREATE INDEX "CatalogueItem_kind_status_position_idx" ON "CatalogueItem"("kind", "status", "position");

-- CreateIndex
CREATE UNIQUE INDEX "CatalogueVersion_itemId_version_key" ON "CatalogueVersion"("itemId", "version");

-- CreateIndex
CREATE INDEX "CataloguePrice_itemId_interval_effectiveFrom_idx" ON "CataloguePrice"("itemId", "interval", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "CatalogueDiscount_code_key" ON "CatalogueDiscount"("code");

-- AddForeignKey
ALTER TABLE "CatalogueVersion" ADD CONSTRAINT "CatalogueVersion_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "CatalogueItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CataloguePrice" ADD CONSTRAINT "CataloguePrice_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "CatalogueItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------- Rules the application also checks, kept by the database too ----------
ALTER TABLE "CatalogueItem" ADD CONSTRAINT "CatalogueItem_code" CHECK ("code" ~ '^[a-z][a-z0-9-]{1,39}$');
ALTER TABLE "CatalogueVersion" ADD CONSTRAINT "CatalogueVersion_version" CHECK ("version" >= 1);
ALTER TABLE "CataloguePrice" ADD CONSTRAINT "CataloguePrice_amount" CHECK ("amountPaise" BETWEEN 0 AND 1000000000);
ALTER TABLE "CataloguePrice" ADD CONSTRAINT "CataloguePrice_currency" CHECK ("currency" = 'INR');
ALTER TABLE "CataloguePrice" ADD CONSTRAINT "CataloguePrice_window" CHECK ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom");
ALTER TABLE "CatalogueDiscount" ADD CONSTRAINT "CatalogueDiscount_code" CHECK ("code" ~ '^[A-Z0-9][A-Z0-9_-]{2,39}$');
ALTER TABLE "CatalogueDiscount" ADD CONSTRAINT "CatalogueDiscount_value" CHECK (("kind" = 'PERCENT' AND "value" BETWEEN 1 AND 10000) OR ("kind" = 'FIXED' AND "value" BETWEEN 1 AND 1000000000));
ALTER TABLE "CatalogueDiscount" ADD CONSTRAINT "CatalogueDiscount_window" CHECK ("validTo" IS NULL OR "validTo" > "validFrom");
ALTER TABLE "CatalogueDiscount" ADD CONSTRAINT "CatalogueDiscount_redemptions" CHECK ("maxRedemptions" IS NULL OR "maxRedemptions" >= 1);
-- At most one open-ended price per item and interval.
CREATE UNIQUE INDEX "CataloguePrice_one_open" ON "CataloguePrice"("itemId", "interval") WHERE "effectiveTo" IS NULL;
-- At most one draft version per item.
CREATE UNIQUE INDEX "CatalogueVersion_one_draft" ON "CatalogueVersion"("itemId") WHERE "status" = 'DRAFT';

-- ---------- A published version is frozen (what was sold can always be read back) ----------
CREATE OR REPLACE FUNCTION zyva_catalogue_version_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" <> 'DRAFT' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'catalogue version % of item % is % and cannot be deleted', OLD."version", OLD."itemId", OLD."status" USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."contents" IS DISTINCT FROM OLD."contents" OR NEW."version" <> OLD."version" OR NEW."itemId" <> OLD."itemId"
       OR (OLD."status" = 'RETIRED' AND NEW."status" <> 'RETIRED') OR NEW."status" = 'DRAFT' THEN
      RAISE EXCEPTION 'catalogue version % of item % is % and cannot be changed: create a new version', OLD."version", OLD."itemId", OLD."status" USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER zyva_catalogue_version_frozen BEFORE UPDATE OR DELETE ON "CatalogueVersion" FOR EACH ROW EXECUTE FUNCTION zyva_catalogue_version_frozen();

-- ---------- A price is never edited: only an end that has not yet passed can move; only a future price can be removed ----------
CREATE OR REPLACE FUNCTION zyva_price_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."effectiveFrom" <= now() THEN
      RAISE EXCEPTION 'price % has taken effect and cannot be deleted: add a new price instead', OLD."id" USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW."itemId" <> OLD."itemId" OR NEW."currency" <> OLD."currency" OR NEW."interval" <> OLD."interval" OR NEW."amountPaise" <> OLD."amountPaise"
     OR NEW."taxInclusive" <> OLD."taxInclusive" OR NEW."effectiveFrom" <> OLD."effectiveFrom"
     OR (OLD."effectiveTo" IS NOT NULL AND OLD."effectiveTo" <= now() AND NEW."effectiveTo" IS DISTINCT FROM OLD."effectiveTo") THEN
    RAISE EXCEPTION 'price % cannot be changed: add a new price with a later start instead', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zyva_price_immutable BEFORE UPDATE OR DELETE ON "CataloguePrice" FOR EACH ROW EXECUTE FUNCTION zyva_price_immutable();

-- ---------- Row-level security: admin console only (no organisation reads the catalogue yet) ----------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['CatalogueItem', 'CatalogueVersion', 'CataloguePrice', 'CatalogueDiscount'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY platform_only ON %I USING (zyva_rls_bypass()) WITH CHECK (zyva_rls_bypass())', t);
  END LOOP;
END $$;

-- The start-up self-check now covers the catalogue.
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
                           'CatalogueItem', 'CatalogueVersion', 'CataloguePrice', 'CatalogueDiscount')
          OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organisationId' AND NOT a.attisdropped))
    )
    SELECT format('table %I: row-level security is not enabled', relname) FROM tenant_tables WHERE NOT relrowsecurity
    UNION ALL SELECT format('table %I: row-level security is not forced', relname) FROM tenant_tables WHERE NOT relforcerowsecurity
    UNION ALL SELECT format('table %I: has no row-level security policy', relname) FROM tenant_tables t
      WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = t.oid)
    UNION ALL SELECT format('table %I: append-only trigger is missing or disabled', x.name)
      FROM (VALUES ('AuditLog'), ('ConsentRecord'), ('PlatformAuditLog'), ('LoginEvent'), ('OrganisationStatusChange')) AS x(name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger tg JOIN tenant_tables t ON t.oid = tg.tgrelid
        WHERE t.relname = x.name AND tg.tgname = 'zyva_append_only' AND tg.tgenabled = 'O')
    UNION ALL SELECT 'no tenant tables found in schema ' || current_schema() WHERE NOT EXISTS (SELECT 1 FROM tenant_tables)
  $$;
