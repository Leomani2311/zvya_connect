import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { Prisma, prisma, runAsSystem } from "@zyva/database";
import { z } from "zod";
import { cashfree, CashfreeError, cashfreeSecret, paiseToRupees, webhookSignatureValid, type CashfreeMode, type CashfreeOrder } from "../core/cashfree.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { cashfreeConfigured, readStorefront, storefrontEntries, type StorefrontEntry } from "../core/storefront.js";
import { addInterval, isPaidSource } from "../core/subscription-lifecycle.js";
import { parse } from "../core/validation.js";

type Tx = Prisma.TransactionClient;
type Interval = "MONTHLY" | "ANNUAL";
const LIVE = ["TRIALING", "ACTIVE", "PAST_DUE"] as const;
/** Renewing is offered from this many days before the period ends (and while past due). */
export const RENEW_WINDOW_DAYS = 15;
const ORDER_TTL_MS = 24 * 3_600_000;

/** Indian mobile numbers, as Cashfree's checkout needs one: 10 digits, or +91 and 10 digits. */
const Phone = z.string().trim().transform((v) => v.replace(/[\s-]/g, "")).pipe(z.string().regex(/^(\+91)?[6-9][0-9]{9}$/, "Enter a 10-digit Indian mobile number"));
const CheckoutInput = z.object({
  planItemId: z.uuid(),
  interval: z.enum(["MONTHLY", "ANNUAL"]),
  extras: z.array(z.object({ itemId: z.uuid(), quantity: z.number().int().min(1).max(100).default(1) }).strict()).max(10).default([]),
  phone: Phone,
}).strict();

export type OrderLine = {
  itemId: string; versionId: string; kind: StorefrontEntry["kind"]; code: string; name: string; quantity: number;
  priceId: string; unitAmountPaise: number; taxInclusive: boolean; netPaise: number; gstPaise: number; totalPaise: number;
};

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

  async checkout(ctx: Ctx, input: unknown) {
    const data = parse(CheckoutInput, input);
    const organisationId = ctx.organisationId;
    const { config } = await readStorefront();
    if (!config.enabled || config.checkout !== "SELF_SERVE" || !config.payments.enabled) throw new ConflictException({ code: "PAYMENTS_OFF", message: "Online payment isn't available. Contact Zyva to change your plan." });
    const mode: CashfreeMode = config.payments.mode;
    if (!cashfreeConfigured(mode)) throw new HttpException({ code: "PAYMENTS_OFF", message: "Online payment isn't available right now. Please try again later." }, HttpStatus.SERVICE_UNAVAILABLE);

    // What is bought: only what the subscription page offers, at today's catalogue price.
    const { entries } = await storefrontEntries(config);
    const plan = entries.find((e) => e.itemId === data.planItemId && e.kind === "PLAN");
    if (!plan) throw new BadRequestException("Choose a plan from the list");
    const lines: OrderLine[] = [this.line(plan, data.interval, 1)];
    const seen = new Set<string>();
    for (const extra of data.extras) {
      const entry = entries.find((e) => e.itemId === extra.itemId && e.kind !== "PLAN");
      if (!entry) throw new BadRequestException("Choose extras from the list");
      if (seen.has(entry.itemId)) throw new BadRequestException(`${entry.name} is listed twice`);
      seen.add(entry.itemId);
      if (entry.kind !== "ADDON" && entry.contents.moduleKeys.every((m) => plan.contents.moduleKeys.includes(m))) throw new BadRequestException(`${entry.name} is already included in ${plan.name}`);
      lines.push(this.line(entry, data.interval, entry.kind === "ADDON" ? extra.quantity : 1));
    }
    const totals = { netPaise: sum(lines, "netPaise"), gstPaise: sum(lines, "gstPaise"), totalPaise: sum(lines, "totalPaise") };

    // New, or the next period of the same paid subscription.
    const live = await this.db.client.subscription.findFirst({ where: { organisationId, status: { in: [...LIVE] } }, include: { items: { where: { removedAt: null } } } });
    let purpose: "NEW" | "RENEWAL" = "NEW";
    if (live?.source === "COMPLIMENTARY") throw new ConflictException({ code: "PLAN_CHANGE_UNAVAILABLE", message: "You have a complimentary plan from Zyva. Contact Zyva to change it." });
    if (live && isPaidSource(live.source)) {
      const same = live.interval === data.interval && sameItems(live.items.map((i) => ({ itemId: i.itemId, quantity: i.quantity })), lines);
      if (!same) throw new ConflictException({ code: "PLAN_CHANGE_UNAVAILABLE", message: "Changing your plan online is coming soon. Contact Zyva to change it now." });
      const opensAt = live.currentPeriodEnd ? live.currentPeriodEnd.getTime() - RENEW_WINDOW_DAYS * 86_400_000 : Infinity;
      if (live.status === "ACTIVE" && Date.now() < opensAt) throw new ConflictException({ code: "ALREADY_PAID", message: `You have paid until ${live.currentPeriodEnd!.toDateString()}. You can renew from ${RENEW_WINDOW_DAYS} days before then.` });
      purpose = "RENEWAL";
    }

    const userId = ctx.userId;
    if (!userId) throw new UnauthorizedException("Sign in to pay");
    const user = await runAsSystem(() => prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, fullName: true } }));
    const fingerprint = JSON.stringify({ purpose, interval: data.interval, mode, phone: data.phone, lines: lines.map((l) => [l.priceId, l.quantity, l.totalPaise]) });

    // The same checkout asked again (double click, back button): the open order, not a new one.
    const open = await runAsSystem(() => prisma.paymentOrder.findMany({ where: { organisationId, status: { in: ["CREATED", "FAILED"] }, createdAt: { gt: new Date(Date.now() - ORDER_TTL_MS + 3_600_000) }, NOT: { paymentSessionId: null } }, orderBy: { createdAt: "desc" }, take: 10 }));
    const reuse = open.find((o) => orderFingerprint(o) === fingerprint);
    if (reuse) return this.checkoutResult(reuse);
    if (await runAsSystem(() => prisma.paymentOrder.count({ where: { organisationId, createdAt: { gt: new Date(Date.now() - 3_600_000) } } })) >= 10) {
      throw new HttpException("Too many payment attempts. Please wait a while and try again.", HttpStatus.TOO_MANY_REQUESTS);
    }

    const orderId = `zc_${randomBytes(12).toString("hex")}`;
    const order = await runAsSystem(() => prisma.paymentOrder.create({ data: {
      organisationId, orderId, purpose, mode, interval: data.interval, lines: lines as unknown as Prisma.InputJsonValue, ...totals,
      gstRateBasisPoints: config.gstRateBasisPoints, subscriptionId: purpose === "RENEWAL" ? live!.id : null, customerPhone: data.phone, createdByUserId: userId,
    } }));
    const webOrigin = (process.env.WEB_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
    const notify = process.env.CASHFREE_NOTIFY_URL;
    let created: CashfreeOrder;
    try {
      created = await cashfree().createOrder(mode, {
        orderId, amountRupees: paiseToRupees(totals.totalPaise),
        customer: { id: `org_${organisationId.replace(/-/g, "")}`, phone: data.phone, email: user.email, name: user.fullName.padEnd(3, " ").slice(0, 100) },
        returnUrl: `${webOrigin}/settings/billing?order={order_id}`, notifyUrl: notify?.startsWith("https://") ? notify : null,
        expiresAt: new Date(Date.now() + ORDER_TTL_MS), note: `${plan.name} (${data.interval.toLowerCase()})`.slice(0, 250), idempotencyKey: order.id,
      });
    } catch (error) {
      await runAsSystem(() => prisma.paymentOrder.update({ where: { id: order.id }, data: { status: "CANCELLED" } }));
      this.log.warn({ msg: "cashfree order not created", orderId, status: (error as CashfreeError).status, code: (error as CashfreeError).code });
      throw new HttpException({ code: "PAYMENT_PROVIDER_ERROR", message: "Payment could not be started. Please try again in a moment." }, HttpStatus.BAD_GATEWAY);
    }
    if (created.amountPaise !== totals.totalPaise || !created.paymentSessionId) {
      await runAsSystem(() => prisma.paymentOrder.update({ where: { id: order.id }, data: { status: "CANCELLED", cfOrderId: created.cfOrderId || null } }));
      this.log.error({ msg: "cashfree order does not match", orderId, expected: totals.totalPaise, got: created.amountPaise });
      throw new HttpException({ code: "PAYMENT_PROVIDER_ERROR", message: "Payment could not be started. Please try again in a moment." }, HttpStatus.BAD_GATEWAY);
    }
    const saved = await runAsSystem(() => prisma.paymentOrder.update({ where: { id: order.id }, data: { cfOrderId: created.cfOrderId, paymentSessionId: created.paymentSessionId } }));
    await runAsSystem(() => prisma.auditLog.create({ data: { organisationId, actorUserId: userId, action: "billing.checkout_started", objectType: "PaymentOrder", objectId: order.id, metadata: { orderId, purpose, interval: data.interval, totalPaise: totals.totalPaise } } }));
    return this.checkoutResult(saved);
  }

  private line(entry: StorefrontEntry, interval: Interval, quantity: number): OrderLine {
    const q = entry.quotes.find((x) => x.interval === interval);
    if (!q) throw new BadRequestException(`${entry.name} isn't offered ${interval === "MONTHLY" ? "monthly" : "yearly"}`);
    return {
      itemId: entry.itemId, versionId: entry.versionId, kind: entry.kind, code: entry.code, name: entry.name, quantity,
      priceId: q.priceId, unitAmountPaise: q.amountPaise, taxInclusive: q.taxInclusive,
      netPaise: q.netPaise * quantity, gstPaise: q.gstPaise * quantity, totalPaise: q.totalPaise * quantity,
    };
  }

  private checkoutResult(o: { orderId: string; mode: string; paymentSessionId: string | null; totalPaise: number }) {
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

    let body: { type?: unknown; data?: { order?: { order_id?: unknown }; payment?: { cf_payment_id?: unknown; payment_status?: unknown } } };
    try { body = JSON.parse(rawBody.toString("utf8")); } catch { throw new BadRequestException(); }
    const type = String(body.type ?? "").slice(0, 60);
    const orderId = typeof body.data?.order?.order_id === "string" ? body.data.order.order_id.slice(0, 45) : null;
    const cfPaymentId = body.data?.payment?.cf_payment_id != null ? String(body.data.payment.cf_payment_id).slice(0, 64) : null;
    const paymentStatus = body.data?.payment?.payment_status != null ? String(body.data.payment.payment_status).slice(0, 30) : null;
    const eventKey = (header("x-idempotency-key") ?? createHash("sha256").update(rawBody).digest("hex")).slice(0, 128);

    const seen = await runAsSystem(() => prisma.paymentEvent.findUnique({ where: { provider_eventKey: { provider: "cashfree", eventKey } } }));
    if (seen) return { received: true, duplicate: true };

    let outcome = "ignored";
    const order = orderId ? await runAsSystem(() => prisma.paymentOrder.findUnique({ where: { orderId } })) : null;
    if (!order) outcome = "ignored_unknown_order";
    else if (order.mode !== mode) outcome = "ignored_wrong_mode";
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

  /** In one transaction, with the order row locked: mark it paid, then start or extend the subscription. */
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
      await tx.paymentOrder.update({ where: { id: order.id }, data: { status: "PAID", paidAt: now, ...(cfPaymentId ? { cfPaymentId } : {}) } });
      const lines = order.lines as unknown as OrderLine[];
      // Lock the organisation's live subscription, so two payments cannot both start one.
      await tx.$queryRaw`SELECT 1 FROM "Subscription" WHERE "organisationId" = ${order.organisationId}::uuid AND "status" IN ('TRIALING', 'ACTIVE', 'PAST_DUE') FOR UPDATE`;
      const live = await tx.subscription.findFirst({ where: { organisationId: order.organisationId, status: { in: [...LIVE] } } });
      const reason = `Paid online, order ${order.orderId}`;
      const meta = { orderId: order.orderId, totalPaise: order.totalPaise, via };
      let subscriptionId: string;

      if (order.purpose === "RENEWAL" && live && live.id === order.subscriptionId && isPaidSource(live.source)) {
        const start = live.status === "ACTIVE" && live.currentPeriodEnd && live.currentPeriodEnd > now ? live.currentPeriodEnd : now;
        const end = addInterval(start, order.interval);
        await tx.subscription.update({ where: { id: live.id }, data: { status: "ACTIVE", currentPeriodStart: start, currentPeriodEnd: end, cancelAtPeriodEnd: false } });
        await tx.subscriptionChange.create({ data: { subscriptionId: live.id, organisationId: order.organisationId, action: "renewed", fromStatus: live.status, toStatus: "ACTIVE", reason, actorUserId: order.createdByUserId, metadata: { ...meta, periodEnd: end.toISOString() } } });
        subscriptionId = live.id;
      } else {
        if (live && live.status !== "TRIALING") {
          // Paid while another subscription started (or the one renewed ended and another began):
          // the money is recorded; a person decides what it buys.
          const problem = `Paid while subscription ${live.id} (${live.source.toLowerCase()}, ${live.status.toLowerCase()}) was live: not applied automatically`;
          await tx.paymentOrder.update({ where: { id: order.id }, data: { problem } });
          this.log.error({ msg: "paid order not applied", orderId: order.orderId, problem });
          return "paid_needs_attention";
        }
        if (live) {
          await tx.subscription.update({ where: { id: live.id }, data: { status: "CANCELLED", endedAt: now } });
          await tx.subscriptionChange.create({ data: { subscriptionId: live.id, organisationId: order.organisationId, action: "cancelled", fromStatus: "TRIALING", toStatus: "CANCELLED", reason: "Replaced by a paid subscription", actorUserId: order.createdByUserId, metadata: meta } });
        }
        const end = addInterval(now, order.interval);
        const created = await tx.subscription.create({ data: { organisationId: order.organisationId, status: "ACTIVE", source: "ONLINE", interval: order.interval, currentPeriodStart: now, currentPeriodEnd: end, createdByUserId: order.createdByUserId } });
        for (const l of lines) {
          await tx.subscriptionItem.create({ data: { subscriptionId: created.id, organisationId: order.organisationId, itemId: l.itemId, versionId: l.versionId, kind: l.kind, code: l.code, name: l.name, quantity: l.quantity, priceId: l.priceId, unitAmountPaise: l.unitAmountPaise, taxInclusive: l.taxInclusive } });
        }
        await tx.subscriptionChange.create({ data: { subscriptionId: created.id, organisationId: order.organisationId, action: "created", toStatus: "ACTIVE", reason, actorUserId: order.createdByUserId, metadata: { ...meta, periodEnd: end.toISOString() } } });
        subscriptionId = created.id;
      }
      await tx.paymentOrder.update({ where: { id: order.id }, data: { appliedAt: now, ...(order.subscriptionId ? {} : { subscriptionId }) } });
      await tx.auditLog.create({ data: { organisationId: order.organisationId, actorUserId: order.createdByUserId, action: order.purpose === "RENEWAL" ? "billing.subscription_renewed" : "billing.subscription_paid", objectType: "Subscription", objectId: subscriptionId, metadata: meta } });
      return "applied";
    }));
  }
}

const sum = (lines: OrderLine[], key: "netPaise" | "gstPaise" | "totalPaise") => lines.reduce((n, l) => n + l[key], 0);

function sameItems(current: Array<{ itemId: string; quantity: number }>, lines: OrderLine[]) {
  const a = current.map((i) => `${i.itemId}:${i.quantity}`).sort();
  const b = lines.map((l) => `${l.itemId}:${l.quantity}`).sort();
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function orderFingerprint(o: { purpose: string; interval: string; mode: string; customerPhone: string; lines: unknown }) {
  const lines = o.lines as OrderLine[];
  return JSON.stringify({ purpose: o.purpose, interval: o.interval, mode: o.mode, phone: o.customerPhone, lines: lines.map((l) => [l.priceId, l.quantity, l.totalPaise]) });
}
