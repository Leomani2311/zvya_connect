// Refunds and credit notes (Sprint 7). A platform admin (payments.refund) returns money against a
// paid payment: through Cashfree for online payments, or recorded as paid back for manual ones. When
// the money is returned a GST credit note is issued against the payment's invoice and, if the admin
// chose so, the subscription paid for ends. Refund rows are checked in the database (never more
// than the payment, amounts never change, status moves once).
import { Logger } from "@nestjs/common";
import { prisma, runAsSystem, type Prisma } from "@zyva/database";
import { cashfree, CashfreeError, type CashfreeRefund } from "../core/cashfree.js";
import { creditNotePrefix, financialYear, GST_STATES, readSeller } from "./invoices.js";

type Tx = Prisma.TransactionClient;
type Order = Prisma.PaymentOrderGetPayload<object>;
type RefundRow = Prisma.RefundGetPayload<object>;
const log = new Logger("Refunds");

/** Cashfree refund_status values that are final. Anything else is still in progress. */
const SUCCEEDED = new Set(["SUCCESS"]);
const FAILED = new Set(["CANCELLED", "REJECTED"]);

/** A refund amount (with GST) split into net and GST in the payment's own proportion. */
export function splitRefund(order: Pick<Order, "totalPaise" | "gstPaise">, amountPaise: number) {
  const gstPaise = amountPaise === order.totalPaise ? order.gstPaise : Math.round((amountPaise * order.gstPaise) / order.totalPaise);
  return { netPaise: amountPaise - gstPaise, gstPaise };
}

/** What has been refunded of a payment, and what is left (failed refunds do not count). */
export async function refundedOf(db: Pick<Tx, "refund">, paymentOrderId: string, totalPaise: number) {
  const sum = await db.refund.aggregate({ where: { paymentOrderId, status: { not: "FAILED" } }, _sum: { amountPaise: true } });
  const refunded = sum._sum.amountPaise ?? 0;
  return { refundedPaise: refunded, remainingPaise: totalPaise - refunded };
}

/**
 * Issues the credit note for a completed refund, against the payment's invoice, in the caller's
 * transaction. Seller, buyer, place of supply and tax split are the invoice's. Null (nothing issued)
 * when the payment has no invoice or the note exists already.
 */
export async function issueCreditNote(tx: Tx, refund: RefundRow, now = new Date()) {
  if (await tx.creditNote.findUnique({ where: { refundId: refund.id }, select: { id: true } })) return null;
  const invoice = await tx.invoice.findUnique({ where: { paymentOrderId: refund.paymentOrderId } });
  if (!invoice) return null;
  const seller = await readSeller(tx);
  // The prefix of this year's series is fixed by its first note; a seller must exist to start one.
  const prefix = seller ? creditNotePrefix(seller) : "CN";
  const cgst = invoice.taxSplit === "CGST_SGST" ? Math.floor(refund.gstPaise / 2) : 0;
  const sgst = invoice.taxSplit === "CGST_SGST" ? refund.gstPaise - cgst : 0;
  const sac = (invoice.lines as Array<{ sac?: string }>)[0]?.sac ?? "";
  const year = financialYear(now);
  const [next] = await tx.$queryRaw<Array<{ lastNumber: number; prefix: string }>>`
    INSERT INTO "CreditNoteSequence" ("financialYear", "prefix", "lastNumber", "updatedAt") VALUES (${year}, ${prefix}, 1, ${now})
    ON CONFLICT ("financialYear") DO UPDATE SET "lastNumber" = "CreditNoteSequence"."lastNumber" + 1, "updatedAt" = ${now}
    RETURNING "lastNumber", "prefix"`;
  const number = `${next!.prefix}/${year.slice(2)}/${String(next!.lastNumber).padStart(5, "0")}`;
  if (number.length > 16) throw new Error("This year's credit note numbers have run out of room");
  return tx.creditNote.create({ data: {
    organisationId: refund.organisationId, refundId: refund.id, invoiceId: invoice.id, number, financialYear: year, sequence: next!.lastNumber, issuedAt: now,
    reason: refund.reason, seller: invoice.seller as Prisma.InputJsonValue, buyer: invoice.buyer as Prisma.InputJsonValue,
    placeOfSupply: invoice.placeOfSupply, taxSplit: invoice.taxSplit,
    lines: [{ description: `${refund.amountPaise === invoice.totalPaise ? "Full refund" : "Partial refund"} of invoice ${invoice.number}`, sac, quantity: 1, taxablePaise: refund.netPaise }],
    taxablePaise: refund.netPaise, cgstPaise: cgst, sgstPaise: sgst, igstPaise: invoice.taxSplit === "IGST" ? refund.gstPaise : 0,
    totalPaise: refund.amountPaise, gstRateBasisPoints: invoice.gstRateBasisPoints,
  } });
}

/**
 * Marks a PENDING refund as done (money returned), in the caller's transaction, with the refund row
 * locked: issues its credit note and, when chosen, ends the subscription the payment was for.
 * Returns false when it was not pending.
 */
export async function completeRefund(tx: Tx, refundRowId: string, now: Date, provider?: { cfRefundId?: string; status?: string; description?: string | null }) {
  await tx.$queryRaw`SELECT 1 FROM "Refund" WHERE "id" = ${refundRowId}::uuid FOR UPDATE`;
  const current = await tx.refund.findUniqueOrThrow({ where: { id: refundRowId } });
  if (current.status !== "PENDING") return false;
  const refund = await tx.refund.update({ where: { id: refundRowId }, data: {
    status: "SUCCEEDED", completedAt: now,
    ...(provider?.cfRefundId && !current.cfRefundId ? { cfRefundId: provider.cfRefundId.slice(0, 64) } : {}),
    ...(provider?.status ? { providerStatus: provider.status.slice(0, 30), statusDescription: provider.description ?? null } : {}),
  } });
  await issueCreditNote(tx, refund, now);
  const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id: refund.paymentOrderId } });
  if (refund.endSubscription && order.subscriptionId) {
    const sub = await tx.subscription.findFirst({ where: { id: order.subscriptionId, status: { in: ["ACTIVE", "PAST_DUE"] } } });
    if (sub) {
      const ended = await tx.subscription.updateMany({ where: { id: sub.id, status: sub.status }, data: { status: "CANCELLED", endedAt: now } });
      if (ended.count) {
        await tx.subscriptionChange.create({ data: { subscriptionId: sub.id, organisationId: sub.organisationId, action: "refunded", fromStatus: sub.status, toStatus: "CANCELLED", reason: refund.reason, actorUserId: refund.requestedByUserId, metadata: { refundId: refund.refundId, amountPaise: refund.amountPaise } } });
      }
    }
  }
  return true;
}

/** Applies what Cashfree reports for a refund. Returns the outcome. */
async function applyRemote(refund: RefundRow, remote: CashfreeRefund) {
  if (remote.refundId !== refund.refundId || remote.amountPaise !== refund.amountPaise) {
    log.error({ msg: "cashfree refund does not match", refundId: refund.refundId, expected: refund.amountPaise, got: remote.amountPaise });
    return "mismatch";
  }
  const status = remote.status.toUpperCase();
  if (SUCCEEDED.has(status)) {
    const done = await runAsSystem(() => prisma.$transaction((tx) => completeRefund(tx, refund.id, new Date(), { cfRefundId: remote.cfRefundId, status, description: remote.description })));
    return done ? "succeeded" : "already_final";
  }
  const data = { providerStatus: status.slice(0, 30), statusDescription: remote.description, ...(remote.cfRefundId && !refund.cfRefundId ? { cfRefundId: remote.cfRefundId.slice(0, 64) } : {}) };
  if (FAILED.has(status)) {
    const updated = await runAsSystem(() => prisma.refund.updateMany({ where: { id: refund.id, status: "PENDING" }, data: { ...data, status: "FAILED" } }));
    return updated.count ? "failed" : "already_final";
  }
  await runAsSystem(() => prisma.refund.updateMany({ where: { id: refund.id, status: "PENDING" }, data }));
  return "pending";
}

/** Sends a new Cashfree refund (its row already saved as PENDING) and applies the answer. */
export async function sendCashfreeRefund(refund: RefundRow, orderId: string) {
  try {
    const remote = await cashfree().createRefund(refund.mode!, {
      orderId, refundId: refund.refundId, amountRupees: (refund.amountPaise / 100).toFixed(2),
      note: refund.reason.replace(/\s+/g, " ").slice(0, 100).padEnd(3, "."), idempotencyKey: refund.id,
    });
    return applyRemote(refund, remote);
  } catch (error) {
    const e = error as CashfreeError;
    // A clear refusal (bad request, not found, not allowed) is final. Anything else may have reached
    // Cashfree, so the refund stays pending and is read back later.
    if (e instanceof CashfreeError && [400, 401, 403, 404].includes(e.status)) {
      await runAsSystem(() => prisma.refund.updateMany({ where: { id: refund.id, status: "PENDING" }, data: { status: "FAILED", providerStatus: (e.code ?? "REFUSED").slice(0, 30), statusDescription: e.message.slice(0, 300) } }));
      return "refused";
    }
    log.warn({ msg: "cashfree refund not confirmed yet", refundId: refund.refundId, status: e?.status });
    return "pending";
  }
}

/** Reads a pending Cashfree refund back from Cashfree and applies it. */
export async function reconcileRefund(refundRowId: string) {
  const refund = await runAsSystem(() => prisma.refund.findUniqueOrThrow({ where: { id: refundRowId }, include: { paymentOrder: { select: { orderId: true } } } }));
  if (refund.status !== "PENDING") return "already_final";
  if (refund.method !== "CASHFREE" || !refund.mode) return "not_cashfree";
  let remote: CashfreeRefund;
  try { remote = await cashfree().getRefund(refund.mode, refund.paymentOrder.orderId, refund.refundId); }
  catch (error) {
    const e = error as CashfreeError;
    // Never reached Cashfree (404 after a while): send it again, with the same idempotency key.
    if (e instanceof CashfreeError && e.status === 404 && Date.now() - refund.createdAt.getTime() > 10 * 60_000) return sendCashfreeRefund(refund, refund.paymentOrder.orderId);
    log.warn({ msg: "cashfree refund not read", refundId: refund.refundId, status: e?.status });
    return "provider_unavailable";
  }
  return applyRemote(refund, remote);
}

/** The sweep: pending Cashfree refunds older than five minutes are read back. Returns how many. */
export async function reconcilePendingRefunds(now = new Date(), batch = 50) {
  const pending = await runAsSystem(() => prisma.refund.findMany({ where: { status: "PENDING", method: "CASHFREE", createdAt: { lte: new Date(now.getTime() - 5 * 60_000) } }, orderBy: { createdAt: "asc" }, take: batch, select: { id: true } }));
  for (const r of pending) {
    try { await reconcileRefund(r.id); } catch (error) { log.error({ msg: "refund check failed", id: r.id, error: (error as Error).message }); }
  }
  return pending.length;
}

/** A credit note as printed (the invoice layout, with the invoice it reduces). */
export const creditNoteView = (c: Prisma.CreditNoteGetPayload<{ include: { invoice: { select: { number: true; issuedAt: true } }; refund: { select: { method: true; reference: true; refundId: true; completedAt: true } } } }>) => ({
  kind: "credit_note" as const,
  id: c.id, number: c.number, issuedAt: c.issuedAt, financialYear: c.financialYear, reason: c.reason,
  seller: c.seller, buyer: c.buyer, placeOfSupply: c.placeOfSupply, placeOfSupplyName: GST_STATES[c.placeOfSupply] ?? null, taxSplit: c.taxSplit,
  lines: c.lines, taxablePaise: c.taxablePaise, cgstPaise: c.cgstPaise, sgstPaise: c.sgstPaise, igstPaise: c.igstPaise, totalPaise: c.totalPaise,
  gstRateBasisPoints: c.gstRateBasisPoints, currency: c.currency,
  against: { number: c.invoice.number, issuedAt: c.invoice.issuedAt },
  refund: { method: c.refund.method, reference: c.refund.reference, refundId: c.refund.refundId, completedAt: c.refund.completedAt },
});
