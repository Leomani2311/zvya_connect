-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('CASHFREE', 'MANUAL');

-- AlterEnum
ALTER TYPE "PaymentOrderPurpose" ADD VALUE 'CHANGE';

-- AlterTable
ALTER TABLE "PaymentOrder" ADD COLUMN     "basis" JSONB,
ADD COLUMN     "method" "PaymentMethod" NOT NULL DEFAULT 'CASHFREE',
ADD COLUMN     "reference" VARCHAR(100),
ADD COLUMN     "switchAt" TIMESTAMP(3),
ADD COLUMN     "switchedAt" TIMESTAMP(3),
ALTER COLUMN "mode" DROP NOT NULL,
ALTER COLUMN "customerPhone" DROP NOT NULL;

-- ---------- Which fields each kind of payment has ----------
-- (Enum values compared as text: 'CHANGE' is new in this transaction.)
-- Cashfree payments have a mode and the phone its checkout needs; manual ones have a reference and
-- no Cashfree ids.
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_method" CHECK (
  ("method" = 'CASHFREE' AND "mode" IS NOT NULL AND "customerPhone" IS NOT NULL AND "reference" IS NULL)
  OR ("method" = 'MANUAL' AND "mode" IS NULL AND "reference" IS NOT NULL AND length(trim("reference")) >= 3
      AND "cfOrderId" IS NULL AND "cfPaymentId" IS NULL AND "paymentSessionId" IS NULL));
ALTER TABLE "PaymentOrder" DROP CONSTRAINT "PaymentOrder_renewal";
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_renewal" CHECK ("purpose"::text NOT IN ('RENEWAL', 'CHANGE') OR "subscriptionId" IS NOT NULL);
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_basis" CHECK (("purpose"::text = 'CHANGE') = ("basis" IS NOT NULL));
ALTER TABLE "PaymentOrder" ADD CONSTRAINT "PaymentOrder_switch" CHECK (("switchAt" IS NULL OR "purpose"::text = 'RENEWAL') AND ("switchedAt" IS NULL OR "switchAt" IS NOT NULL));

-- ---------- The rules, extended to the new fields ----------
-- How it was paid, its reference and what a change was priced from never change; the item switch
-- of a renewal is set once and done once.
CREATE OR REPLACE FUNCTION zyva_payment_order_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment order % cannot be deleted', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF ROW(NEW."organisationId", NEW."orderId", NEW."purpose", NEW."method", NEW."mode", NEW."interval", NEW."lines", NEW."netPaise", NEW."gstPaise", NEW."totalPaise", NEW."gstRateBasisPoints", NEW."currency", NEW."customerPhone", NEW."reference", NEW."basis", NEW."createdByUserId", NEW."createdAt")
     IS DISTINCT FROM ROW(OLD."organisationId", OLD."orderId", OLD."purpose", OLD."method", OLD."mode", OLD."interval", OLD."lines", OLD."netPaise", OLD."gstPaise", OLD."totalPaise", OLD."gstRateBasisPoints", OLD."currency", OLD."customerPhone", OLD."reference", OLD."basis", OLD."createdByUserId", OLD."createdAt") THEN
    RAISE EXCEPTION 'payment order %: what it buys and costs never changes', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD."cfOrderId" IS NOT NULL AND NEW."cfOrderId" IS DISTINCT FROM OLD."cfOrderId")
     OR (OLD."cfPaymentId" IS NOT NULL AND NEW."cfPaymentId" IS DISTINCT FROM OLD."cfPaymentId")
     OR (OLD."paidAt" IS NOT NULL AND NEW."paidAt" IS DISTINCT FROM OLD."paidAt")
     OR (OLD."appliedAt" IS NOT NULL AND NEW."appliedAt" IS DISTINCT FROM OLD."appliedAt")
     OR (OLD."subscriptionId" IS NOT NULL AND NEW."subscriptionId" IS DISTINCT FROM OLD."subscriptionId")
     OR (OLD."switchAt" IS NOT NULL AND NEW."switchAt" IS DISTINCT FROM OLD."switchAt")
     OR (OLD."switchedAt" IS NOT NULL AND NEW."switchedAt" IS DISTINCT FROM OLD."switchedAt") THEN
    RAISE EXCEPTION 'payment order %: Cashfree ids, payment and application are set once', OLD."id" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."status" <> OLD."status" AND NOT (
       (OLD."status" = 'CREATED' AND NEW."status" IN ('FAILED', 'PAID', 'EXPIRED', 'CANCELLED'))
    OR (OLD."status" = 'FAILED' AND NEW."status" IN ('PAID', 'EXPIRED', 'CANCELLED'))) THEN
    RAISE EXCEPTION 'payment order %: % cannot change to %', OLD."id", OLD."status", NEW."status" USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Renewals whose items switch at the start of the new period (the sweep looks for these).
CREATE INDEX "PaymentOrder_switch_due" ON "PaymentOrder" ("switchAt") WHERE "switchAt" IS NOT NULL AND "switchedAt" IS NULL;
-- A manual payment's reference is recorded once per organisation (no double entry).
CREATE UNIQUE INDEX "PaymentOrder_manual_reference" ON "PaymentOrder" ("organisationId", lower("reference")) WHERE "method" = 'MANUAL';
