-- Rollback for migration 20270101125529_payment_changes.
--
-- Run by hand, as the owner role, only after deploying an API build from before the migration
-- (5e-1):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/database/sql/rollback/20270101125529_payment_changes.sql
--
-- Refused while manual payments, upgrade payments or renewals waiting to switch items exist: those
-- are records of money received that the older schema cannot hold.

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "PaymentOrder" WHERE "method" = 'MANUAL' OR "purpose"::text = 'CHANGE' OR "switchAt" IS NOT NULL) THEN
    RAISE EXCEPTION 'manual, upgrade or item-switching payments exist: rolling back would lose them';
  END IF;
END $$;

DROP INDEX IF EXISTS "PaymentOrder_switch_due";
DROP INDEX IF EXISTS "PaymentOrder_manual_reference";
ALTER TABLE "PaymentOrder" DROP CONSTRAINT "PaymentOrder_method", DROP CONSTRAINT "PaymentOrder_basis", DROP CONSTRAINT "PaymentOrder_switch", DROP CONSTRAINT "PaymentOrder_renewal";

-- The rules as they were in 20270101115717_payments.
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

ALTER TABLE "PaymentOrder" DROP COLUMN "basis", DROP COLUMN "method", DROP COLUMN "reference", DROP COLUMN "switchAt", DROP COLUMN "switchedAt";
ALTER TABLE "PaymentOrder" ALTER COLUMN "mode" SET NOT NULL, ALTER COLUMN "customerPhone" SET NOT NULL;
DROP TYPE "PaymentMethod";

-- Postgres cannot drop an enum value: rebuild the type without CHANGE.
ALTER TYPE "PaymentOrderPurpose" RENAME TO "PaymentOrderPurpose_old";
CREATE TYPE "PaymentOrderPurpose" AS ENUM ('NEW', 'RENEWAL');
ALTER TABLE "PaymentOrder" ALTER COLUMN "purpose" TYPE "PaymentOrderPurpose" USING ("purpose"::text::"PaymentOrderPurpose");
DROP TYPE "PaymentOrderPurpose_old";
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_renewal" CHECK ("purpose" <> 'RENEWAL' OR "subscriptionId" IS NOT NULL);

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20270101125529_payment_changes';

COMMIT;
