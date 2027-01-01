import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { Prisma, prisma, runAsSystem } from "@zyva/database";
import { z } from "zod";
import { cashfree, CashfreeError, cashfreeSecret, paiseToRupees, webhookSignatureValid, type CashfreeMode, type CashfreeOrder } from "../core/cashfree.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { cashfreeConfigured, readStorefront, storefrontEntries } from "../core/storefront.js";
import { parse } from "../core/validation.js";
import { issueInvoice, readSeller } from "./invoices.js";
import { reconcileRefund } from "./refunds.js";
import { applyOrder, decide, liveState, priceBasket, type Decision, type OrderLine, type Priced } from "./orders.js";

export { RENEW_WINDOW_DAYS, type OrderLine } from "./orders.js";
const ORDER_TTL_MS = 24 * 3_600_000;

/** Indian mobile numbers, as Cashfree's checkout needs one: 10 digits, or +91 and 10 digits. */
const Phone = z.string().trim().transform((v) => v.replace(/[\s-]/g, "")).pipe(z.string().regex(/^(\+91)?[6-9][0-9]{9}$/, "Enter a 10-digit Indian mobile number"));
const BasketInput = z.object({
  planItemId: z.uuid(),
  interval: z.enum(["MONTHLY", "ANNUAL"]),
  extras: z.array(z.object({ itemId: z.uuid(), quantity: z.number().int().min(1).max(100).default(1) }).strict()).max(10).default([]),
}).strict();
const CheckoutInput = BasketInput.extend({ phone: Phone }).strict();

/**
 * Online payment with Cashfree (pay per period). The amount is worked out here from the catalogue
 * and the subscription page, fixed in a PaymentOrder, and nothing is switched on until Cashfree
 * confirms the payment: by its signed webhook, or when the customer comes back, and in both cases
 * only after asking Cashfree's order API for the order's status and checking the amount.
 */
@Injectable()
export class PaymentsService {
  private readonly log = new Logger("Payments");
  constructor(private readonly db: DatabaseService) {}

  // ---------- Checkout ----------

  /**
   * What paying for this basket would cost now, worked out as checkout would (the dialog shows it
   * before the customer pays): NEW, RENEWAL, or CHANGE with the upgrade's share of the period.
   */
  async quote(ctx: Ctx, input: unknown) {
    const basket = parse(BasketInput, input);
    const { decision, priced } = await this.priceFor(ctx.organisationId, basket);
    return {
      purpose: decision.purpose, interval: basket.interval,
      lines: priced.lines.map((l) => ({ itemId: l.itemId, name: l.name, kind: l.kind, quantity: l.quantity, netPaise: l.netPaise, gstPaise: l.gstPaise, totalPaise: l.totalPaise })),
      netPaise: decision.netPaise, gstPaise: decision.gstPaise, totalPaise: decision.totalPaise,
      startsAt: decision.startsAt,
      proration: decision.basis ? { share: decision.basis.share, periodEnd: decision.basis.periodEnd, currentNetPaise: decision.basis.currentNetPaise, newNetPaise: decision.basis.newNetPaise } : null,
    };
  }

  /** The subscription page's offer, priced for this basket, and what paying would be now. */
  private async priceFor(organisationId: string, basket: z.infer<typeof BasketInput>): Promise<{ decision: Decision; priced: Priced; mode: CashfreeMode; gstRateBasisPoints: number }> {
    const { config } = await readStorefront();
    if (!config.enabled || config.checkout !== "SELF_SERVE" || !config.payments.enabled) throw new ConflictException({ code: "PAYMENTS_OFF", message: "Online payment isn't available. Contact Zyva to change your plan." });
    const mode: CashfreeMode = config.payments.mode;
    // Every payment gets a GST invoice, so none is taken before the seller's details are set.
    if (!cashfreeConfigured(mode) || !await readSeller()) throw new HttpException({ code: "PAYMENTS_OFF", message: "Online payment isn't available right now. Please try again later." }, HttpStatus.SERVICE_UNAVAILABLE);
    const { entries } = await storefrontEntries(config);
    const priced = priceBasket(entries, basket);
    const state = await runAsSystem(() => liveState(prisma, organisationId));
    return { decision: decide(state, priced, basket, config.gstRateBasisPoints, new Date()), priced, mode, gstRateBasisPoints: config.gstRateBasisPoints };
  }

  async checkout(ctx: Ctx, input: unknown) {
    const data = parse(CheckoutInput, input);
    const organisationId = ctx.organisationId;
    const userId = ctx.userId;
    if (!userId) throw new UnauthorizedException("Sign in to pay");
    const { decision, priced, mode, gstRateBasisPoints } = await this.priceFor(organisationId, data);

    const user = await runAsSystem(() => prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, fullName: true } }));
    const fingerprint = JSON.stringify({ purpose: decision.purpose, interval: data.interval, mode, phone: data.phone, total: decision.totalPaise, lines: decision.lines.map((l) => [l.priceId, l.quantity, l.totalPaise]) });

    // The same checkout asked again (double click, back button): the open order, not a new one.
    const open = await runAsSystem(() => prisma.paymentOrder.findMany({ where: { organisationId, method: "CASHFREE", status: { in: ["CREATED", "FAILED"] }, createdAt: { gt: new Date(Date.now() - ORDER_TTL_MS + 3_600_000) }, NOT: { paymentSessionId: null } }, orderBy: { createdAt: "desc" }, take: 10 }));
    // An upgrade's price moves with time, so only a very recent one is reused.
    const reuse = open.find((o) => orderFingerprint(o) === fingerprint && (o.purpose !== "CHANGE" || Date.now() - o.createdAt.getTime() < 10 * 60_000));
    if (reuse) return this.checkoutResult(reuse);
    if (await runAsSystem(() => prisma.paymentOrder.count({ where: { organisationId, createdAt: { gt: new Date(Date.now() - 3_600_000) } } })) >= 10) {
      throw new HttpException("Too many payment attempts. Please wait a while and try again.", HttpStatus.TOO_MANY_REQUESTS);
    }

    const orderId = `zc_${randomBytes(12).toString("hex")}`;
    const order = await runAsSystem(() => prisma.paymentOrder.create({ data: {
      organisationId, orderId, purpose: decision.purpose, method: "CASHFREE", mode, interval: data.interval, lines: decision.lines as unknown as Prisma.InputJsonValue,
      netPaise: decision.netPaise, gstPaise: decision.gstPaise, totalPaise: decision.totalPaise, gstRateBasisPoints,
      basis: decision.basis ? decision.basis as unknown as Prisma.InputJsonValue : Prisma.DbNull,
      subscriptionId: decision.subscriptionId, customerPhone: data.phone, createdByUserId: userId,
    } }));
    const webOrigin = (process.env.WEB_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
    const notify = process.env.CASHFREE_NOTIFY_URL;
    const what = decision.purpose === "CHANGE" ? `Upgrade to ${priced.plan.name}` : `${priced.plan.name} (${data.interval.toLowerCase()})`;
    let created: CashfreeOrder;
    try {
      created = await cashfree().createOrder(mode, {
        orderId, amountRupees: paiseToRupees(decision.totalPaise),
        customer: { id: `org_${organisationId.replace(/-/g, "")}`, phone: data.phone, email: user.email, name: user.fullName.padEnd(3, " ").slice(0, 100) },
        returnUrl: `${webOrigin}/settings/billing?order={order_id}`, notifyUrl: notify?.startsWith("https://") ? notify : null,
        expiresAt: new Date(Date.now() + ORDER_TTL_MS), note: what.slice(0, 250), idempotencyKey: order.id,
      });
    } catch (error) {
      await runAsSystem(() => prisma.paymentOrder.update({ where: { id: order.id }, data: { status: "CANCELLED" } }));
      this.log.warn({ msg: "cashfree order not created", orderId, status: (error as CashfreeError).status, code: (error as CashfreeError).code });
      throw new HttpException({ code: "PAYMENT_PROVIDER_ERROR", message: "Payment could not be started. Please try again in a moment." }, HttpStatus.BAD_GATEWAY);
    }
    if (created.amountPaise !== decision.totalPaise || !created.paymentSessionId) {
      await runAsSystem(() => prisma.paymentOrder.update({ where: { id: order.id }, data: { status: "CANCELLED", cfOrderId: created.cfOrderId || null } }));
      this.log.error({ msg: "cashfree order does not match", orderId, expected: decision.totalPaise, got: created.amountPaise });
      throw new HttpException({ code: "PAYMENT_PROVIDER_ERROR", message: "Payment could not be started. Please try again in a moment." }, HttpStatus.BAD_GATEWAY);
    }
    const saved = await runAsSystem(() => prisma.paymentOrder.update({ where: { id: order.id }, data: { cfOrderId: created.cfOrderId, paymentSessionId: created.paymentSessionId } }));
    await runAsSystem(() => prisma.auditLog.create({ data: { organisationId, actorUserId: userId, action: "billing.checkout_started", objectType: "PaymentOrder", objectId: order.id, metadata: { orderId, purpose: decision.purpose, interval: data.interval, totalPaise: decision.totalPaise } } }));
    return this.checkoutResult(saved);
  }

  private checkoutResult(o: { orderId: string; mode: string | null; paymentSessionId: string | null; totalPaise: number }) {
    return { orderId: o.orderId, mode: o.mode === "LIVE" ? "production" : "sandbox", paymentSessionId: o.paymentSessionId, totalPaise: o.totalPaise };
  }

  // ---------- Status (the customer comes back from Cashfree) ----------

  /** The order's status; asks Cashfree first while it is still open, and applies it if paid. */
  async status(ctx: Ctx, orderId: string) {
    if (!/^[A-Za-z0-9_-]{3,45}$/.test(orderId)) throw new NotFoundException();
    // Row-level security: only this organisation's orders.
    const order = await this.db.client.paymentOrder.findFirst({ where: { orderId, organisationId: ctx.organisationId } });
    if (!order) throw new NotFoundException();
    if (order.status === "CREATED" || order.status === "FAILED") await this.reconcile(order.orderId, null, "return");
    const now = await this.db.client.paymentOrder.findFirstOrThrow({ where: { id: order.id }, select: { orderId: true, status: true, totalPaise: true, purpose: true, paidAt: true, appliedAt: true, problem: true } });
    return { orderId: now.orderId, status: now.status, totalPaise: now.totalPaise, purpose: now.purpose, paidAt: now.paidAt, applied: Boolean(now.appliedAt), needsAttention: Boolean(now.problem) };
  }

  /** The organisation's payments, newest first (no Cashfree ids or session tokens). */
  async orders(ctx: Ctx) {
    const rows = await this.db.client.paymentOrder.findMany({
      where: { organisationId: ctx.organisationId, status: { not: "CANCELLED" } }, orderBy: { createdAt: "desc" }, take: 20,
      select: { orderId: true, purpose: true, status: true, interval: true, netPaise: true, gstPaise: true, totalPaise: true, lines: true, createdAt: true, paidAt: true },
    });
    return { data: rows.map((r) => ({ ...r, lines: (r.lines as unknown as OrderLine[]).map((l) => ({ name: l.name, quantity: l.quantity, totalPaise: l.totalPaise })) })) };
  }

  // ---------- Webhook ----------

  /**
   * A Cashfree webhook. Refused (401) unless signed with one of the configured secret keys. Every
   * signed event is recorded once (repeats are answered 200 and ignored). A success is never taken
   * on the webhook's word: the order is read back from Cashfree's API before anything is applied.
   */
  async webhook(rawBody: Buffer | undefined, headers: Record<string, string | string[] | undefined>) {
    const header = (name: string) => { const v = headers[name]; return Array.isArray(v) ? v[0] : v; };
    const signature = header("x-webhook-signature");
    const timestamp = header("x-webhook-timestamp");
    if (!rawBody || !signature || !timestamp || !/^\d{10,16}$/.test(timestamp)) throw new UnauthorizedException();
    const mode = (["TEST", "LIVE"] as const).find((m) => { const secret = cashfreeSecret(m); return secret ? webhookSignatureValid(rawBody, timestamp, signature, secret) : false; });
    if (!mode) throw new UnauthorizedException();
    // Cashfree retries for a while; anything much older is a replay.
    const sent = Number(timestamp) > 1e12 ? Number(timestamp) : Number(timestamp) * 1000;
    if (Math.abs(Date.now() - sent) > 3 * 86_400_000) throw new UnauthorizedException();

    let body: { type?: unknown; data?: { order?: { order_id?: unknown }; payment?: { cf_payment_id?: unknown; payment_status?: unknown }; refund?: { order_id?: unknown; refund_id?: unknown; refund_status?: unknown } } };
    try { body = JSON.parse(rawBody.toString("utf8")); } catch { throw new BadRequestException(); }
    const type = String(body.type ?? "").slice(0, 60);
    const rawOrderId = body.data?.order?.order_id ?? body.data?.refund?.order_id;
    const orderId = typeof rawOrderId === "string" ? rawOrderId.slice(0, 45) : null;
    const refundId = typeof body.data?.refund?.refund_id === "string" ? body.data.refund.refund_id.slice(0, 40) : null;
    const cfPaymentId = body.data?.payment?.cf_payment_id != null ? String(body.data.payment.cf_payment_id).slice(0, 64) : null;
    const paymentStatus = (body.data?.payment?.payment_status ?? body.data?.refund?.refund_status) != null ? String(body.data?.payment?.payment_status ?? body.data?.refund?.refund_status).slice(0, 30) : null;
    const eventKey = (header("x-idempotency-key") ?? createHash("sha256").update(rawBody).digest("hex")).slice(0, 128);

    const seen = await runAsSystem(() => prisma.paymentEvent.findUnique({ where: { provider_eventKey: { provider: "cashfree", eventKey } } }));
    if (seen) return { received: true, duplicate: true };

    let outcome = "ignored";
    const order = orderId ? await runAsSystem(() => prisma.paymentOrder.findUnique({ where: { orderId } })) : null;
    if (!order) outcome = "ignored_unknown_order";
    else if (order.mode !== mode) outcome = "ignored_wrong_mode";
    else if (type === "REFUND_STATUS_WEBHOOK") {
      // Like payments, never on the webhook's word: the refund is read back from Cashfree.
      const refund = refundId ? await runAsSystem(() => prisma.refund.findFirst({ where: { refundId, paymentOrderId: order.id } })) : null;
      outcome = refund ? `refund_${await reconcileRefund(refund.id)}` : "ignored_unknown_refund";
    }
    else if (type === "PAYMENT_SUCCESS_WEBHOOK") outcome = await this.reconcile(order.orderId, cfPaymentId, "webhook");
    else if (type === "PAYMENT_FAILED_WEBHOOK" || type === "PAYMENT_USER_DROPPED_WEBHOOK") {
      const updated = await runAsSystem(() => prisma.paymentOrder.updateMany({ where: { id: order.id, status: "CREATED" }, data: { status: "FAILED" } }));
      outcome = updated.count ? "failed_recorded" : `ignored_${order.status.toLowerCase()}`;
    }
    try {
      await runAsSystem(() => prisma.paymentEvent.create({ data: { provider: "cashfree", eventKey, type, orderId, cfPaymentId, paymentStatus, outcome } }));
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    }
    return { received: true };
  }

  // ---------- Confirming and applying ----------

  /**
   * Reads the order from Cashfree and, when it is PAID for exactly our amount in rupees, records the
   * payment and applies it, once. Returns what happened.
   */
  async reconcile(orderId: string, cfPaymentId: string | null, via: "webhook" | "return"): Promise<string> {
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    if (order.status === "PAID") return "already_paid";
    if (order.method !== "CASHFREE" || !order.mode) return "not_cashfree";
    let remote: CashfreeOrder;
    try { remote = await cashfree().getOrder(order.mode, orderId); }
    catch (error) {
      this.log.warn({ msg: "cashfree order not read", orderId, via, status: (error as CashfreeError).status });
      return "provider_unavailable";
    }
    if (remote.orderStatus === "EXPIRED" || remote.orderStatus === "TERMINATED") {
      await runAsSystem(() => prisma.paymentOrder.updateMany({ where: { id: order.id, status: { in: ["CREATED", "FAILED"] } }, data: { status: "EXPIRED" } }));
      return "expired";
    }
    if (remote.orderStatus !== "PAID") return "not_paid";
    if (remote.amountPaise !== order.totalPaise || remote.currency !== "INR" || remote.orderId !== order.orderId) {
      const problem = `Cashfree reports ${remote.currency} ${remote.amountPaise / 100} paid; the order is INR ${order.totalPaise / 100}`;
      await runAsSystem(() => prisma.paymentOrder.updateMany({ where: { id: order.id, problem: null }, data: { problem } }));
      this.log.error({ msg: "paid amount does not match the order", orderId, expected: order.totalPaise, got: remote.amountPaise, currency: remote.currency });
      return "mismatch";
    }
    return this.applyPaid(order.id, cfPaymentId, via);
  }

  /** In one transaction, with the order row locked: mark it paid, then apply it (orders.ts). */
  private applyPaid(paymentOrderId: string, cfPaymentId: string | null, via: string) {
    return runAsSystem(() => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "PaymentOrder" WHERE "id" = ${paymentOrderId}::uuid FOR UPDATE`;
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id: paymentOrderId } });
      if (order.status === "PAID") return "already_paid";
      if (order.status !== "CREATED" && order.status !== "FAILED") {
        // Cashfree says paid, but the order was closed here: record it for a person, never apply it.
        await tx.paymentOrder.updateMany({ where: { id: order.id, problem: null }, data: { problem: `Cashfree reports this ${order.status.toLowerCase()} order as paid: refund or apply by hand` } });
        this.log.error({ msg: "paid order was closed", orderId: order.orderId, status: order.status });
        return "paid_after_close";
      }
      const now = new Date();
      const paid = await tx.paymentOrder.update({ where: { id: order.id }, data: { status: "PAID", paidAt: now, ...(cfPaymentId ? { cfPaymentId } : {}) } });
      const result = await applyOrder(tx, paid, via, now);
      if (result === "applied") await issueInvoice(tx, paid, now);
      return result;
    }));
  }
}

function orderFingerprint(o: { purpose: string; interval: string; mode: string | null; customerPhone: string | null; totalPaise: number; lines: unknown }) {
  const lines = o.lines as OrderLine[];
  return JSON.stringify({ purpose: o.purpose, interval: o.interval, mode: o.mode, phone: o.customerPhone, total: o.totalPaise, lines: lines.map((l) => [l.priceId, l.quantity, l.totalPaise]) });
}
