import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { Prisma, prisma, runAsSystem } from "@zyva/database";
import { invoiceView, issueInvoice, readSeller } from "../billing/invoices.js";
import { applyOrder, decide, liveState, priceBasket } from "../billing/orders.js";
import { completeRefund, creditNoteView, reconcileRefund, refundedOf, sendCashfreeRefund, splitRefund } from "../billing/refunds.js";
import { cashfreeConfigured, readStorefront, storefrontEntries } from "../core/storefront.js";
import { z } from "zod";
import { DatabaseService } from "../core/database.service.js";
import { parse } from "../core/validation.js";
import { recordPlatformAudit } from "./platform-audit.js";
import { Contents } from "./platform-catalogue.service.js";
import type { Admin } from "./platform.service.js";

type Status = "TRIALING" | "ACTIVE" | "PAST_DUE" | "CANCELLED" | "EXPIRED";
type Tx = Prisma.TransactionClient;

import { TRIAL_DAYS } from "../core/subscription-lifecycle.js";
export { TRIAL_DAYS };
export const LIVE_STATUSES = ["TRIALING", "ACTIVE", "PAST_DUE"] as const satisfies readonly Status[];

/** The state machine; the database checks the same transitions (zyva_subscription_rules). */
const TRANSITIONS: Record<Status, readonly Status[]> = {
  TRIALING: ["ACTIVE", "EXPIRED", "CANCELLED"],
  ACTIVE: ["PAST_DUE", "EXPIRED", "CANCELLED"],
  PAST_DUE: ["ACTIVE", "EXPIRED", "CANCELLED"],
  CANCELLED: [],
  EXPIRED: [],
};
export const canTransition = (from: Status, to: Status) => TRANSITIONS[from].includes(to);

const assertId = (id: string) => { if (!z.uuid().safeParse(id).success) throw new NotFoundException(); };
const Reason = z.string().trim().min(5, "Give a reason (at least 5 characters)").max(500);
const Addon = z.object({ itemId: z.uuid(), quantity: z.number().int().min(1).max(1000).default(1) });

/**
 * Paid subscriptions start only with a confirmed payment (5d), so an admin can start only a trial
 * or a complimentary subscription here.
 */
const StartInput = z.object({
  source: z.enum(["TRIAL", "COMPLIMENTARY"]),
  planItemId: z.uuid(),
  addons: z.array(Addon).max(20).default([]),
  /** Complimentary only: when it ends (left out: until cancelled). At most 5 years ahead. */
  endsAt: z.coerce.date().nullable().optional()
    .refine((d) => !d || d.getTime() > Date.now(), "The end must be in the future")
    .refine((d) => !d || d.getTime() < Date.now() + 5 * 365 * 86_400_000, "The end must be within 5 years"),
  reason: Reason,
}).refine((d) => d.source === "COMPLIMENTARY" || !d.endsAt, { message: `A trial always lasts ${TRIAL_DAYS} days`, path: ["endsAt"] });
const CancelInput = z.object({ reason: Reason, atPeriodEnd: z.boolean().default(false) });
const AddItemInput = Addon.extend({ reason: Reason });
const RemoveItemInput = z.object({ reason: Reason });
/**
 * A payment received outside Cashfree (bank transfer, cheque). The amount is the catalogue's; the
 * admin confirms it by entering what was received, which must match (no discounts yet).
 */
const PaymentInput = z.object({
  planItemId: z.uuid(),
  interval: z.enum(["MONTHLY", "ANNUAL"]),
  extras: z.array(Addon).max(20).default([]),
  amountPaise: z.number().int().min(100).max(100_000_000),
  reference: z.string().trim().min(3, "Give the bank or cheque reference").max(100),
  receivedOn: z.coerce.date()
    .refine((d) => d.getTime() <= Date.now() + 86_400_000, "The payment can't be received in the future")
    .refine((d) => d.getTime() > Date.now() - 90 * 86_400_000, "Record payments within 90 days of receiving them"),
  reason: Reason,
}).strict();

type Sellable = { id: string; kind: "PLAN" | "MODULE" | "BUNDLE" | "ADDON"; code: string; name: string; versionId: string; moduleKeys: string[]; price: { id: string; amountPaise: number; interval: string } | null };

const RefundInput = z.object({
  amountPaise: z.number().int().min(100, "Refund at least one rupee").max(100_000_000),
  reason: z.string().trim().min(5, "Say why (at least 5 characters)").max(500),
  endSubscription: z.boolean(),
  reference: z.string().trim().min(3).max(100).optional(),
}).strict();

/** Subscriptions as admins manage them, before payments: trials and complimentary plans. */
@Injectable()
export class PlatformSubscriptionsService {
  constructor(private readonly db: DatabaseService) {}

  /** The live subscription (or the latest ended one), its items, history and what can be added. */
  async get(actor: Admin, organisationId: string) {
    await this.inScope(actor, organisationId);
    const db = this.db.client;
    const subscription = await db.subscription.findFirst({
      where: { organisationId }, orderBy: [{ endedAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }],
      include: { items: { orderBy: [{ removedAt: { sort: "asc", nulls: "first" } }, { addedAt: "asc" }] } },
    });
    const [changes, options, payments] = await Promise.all([
      subscription ? db.subscriptionChange.findMany({ where: { organisationId }, orderBy: { createdAt: "desc" }, take: 30 }) : Promise.resolve([]),
      this.sellable(),
      db.paymentOrder.findMany({
        where: { organisationId, OR: [{ status: { in: ["PAID", "FAILED", "CREATED"] } }, { NOT: { problem: null } }] }, orderBy: { createdAt: "desc" }, take: 30,
        select: { orderId: true, method: true, purpose: true, status: true, interval: true, totalPaise: true, reference: true, paidAt: true, appliedAt: true, switchAt: true, problem: true, createdAt: true, lines: true, invoice: { select: { id: true, number: true } },
          refunds: { orderBy: { createdAt: "desc" }, select: { id: true, refundId: true, method: true, amountPaise: true, reason: true, reference: true, endSubscription: true, status: true, providerStatus: true, statusDescription: true, createdAt: true, completedAt: true, creditNote: { select: { id: true, number: true } } } } },
      }),
    ]);
    const ids = [...new Set(changes.map((c) => c.actorUserId).filter((id): id is string => Boolean(id)))];
    const people = new Map((ids.length ? await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } }) : []).map((u) => [u.id, u]));
    return {
      subscription: subscription ? { ...subscription, live: (LIVE_STATUSES as readonly string[]).includes(subscription.status) } : null,
      changes: changes.map((c) => ({ ...c, actor: c.actorUserId ? people.get(c.actorUserId) ?? null : null })),
      options: { trialDays: TRIAL_DAYS, plans: options.filter((o) => o.kind === "PLAN"), extras: options.filter((o) => o.kind !== "PLAN") },
      payments: payments.map(({ lines, ...p }) => {
        const refundedPaise = p.refunds.filter((r) => r.status !== "FAILED").reduce((sum, r) => sum + r.amountPaise, 0);
        return { ...p, refundedPaise, refundablePaise: p.status === "PAID" ? p.totalPaise - refundedPaise : 0, items: (lines as Array<{ name: string; quantity: number }>).map((l) => ({ name: l.name, quantity: l.quantity })) };
      }),
    };
  }

  async start(actor: Admin, organisationId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    const data = parse(StartInput, input);
    const organisation = await this.db.client.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { status: true } });
    if (organisation.status === "DELETED") throw new BadRequestException("This organisation has been deleted");
    const plan = await this.sellableItem(data.planItemId, ["PLAN"]);
    const extras = await Promise.all(data.addons.map(async (a) => ({ ...a, item: await this.sellableItem(a.itemId, ["MODULE", "BUNDLE", "ADDON"]) })));
    const seen = new Set<string>();
    for (const e of extras) {
      if (seen.has(e.item.id)) throw new BadRequestException(`${e.item.name} is listed twice: use the quantity instead`);
      seen.add(e.item.id);
      this.assertNotIncluded(e.item, plan.moduleKeys);
    }
    const now = new Date();
    const end = data.source === "TRIAL" ? new Date(now.getTime() + TRIAL_DAYS * 86_400_000) : data.endsAt ?? null;
    try {
      const created = await this.db.client.$transaction(async (tx) => {
        const subscription = await tx.subscription.create({ data: {
          organisationId, status: data.source === "TRIAL" ? "TRIALING" : "ACTIVE", source: data.source,
          currentPeriodStart: now, currentPeriodEnd: end, trialEndsAt: data.source === "TRIAL" ? end : null, createdByUserId: actor.userId,
        } });
        for (const { item, quantity } of [{ item: plan, quantity: 1 }, ...extras]) await this.addItemRow(tx, subscription.id, organisationId, item, quantity);
        const metadata = { plan: plan.code, extras: extras.map((e) => ({ code: e.item.code, quantity: e.quantity })), endsAt: end?.toISOString() ?? null, listPricePaise: plan.price?.amountPaise ?? null };
        await tx.subscriptionChange.create({ data: { subscriptionId: subscription.id, organisationId, action: "created", toStatus: subscription.status, reason: data.reason, actorUserId: actor.userId, metadata } });
        await recordPlatformAudit(actor, { action: data.source === "TRIAL" ? "platform.subscription_trial_started" : "platform.subscription_complimentary_started", targetType: "Subscription", targetId: subscription.id, tenantId: organisationId, metadata: { ...metadata, reason: data.reason } }, tx);
        return subscription;
      });
      void created;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ConflictException("This organisation already has a live subscription. Cancel it first.");
      throw error;
    }
    return this.get(actor, organisationId);
  }

  /**
   * Records a payment received outside Cashfree, and applies it as a paid order would be: it starts
   * a paid (MANUAL) subscription, replacing a trial, or renews the paid one from the end of its
   * period (any time; items switch then if they differ). One transaction; the reference is unique
   * per organisation, so the same transfer cannot be recorded twice.
   */
  async recordPayment(actor: Admin, organisationId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    const data = parse(PaymentInput, input);
    const organisation = await this.db.client.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { status: true } });
    if (organisation.status === "DELETED") throw new BadRequestException("This organisation has been deleted");
    if (!await readSeller(this.db.client)) throw new ConflictException({ code: "SELLER_DETAILS_MISSING", message: "Set up Zyva's invoice details (Settings) first: every payment gets a GST invoice" });
    // Priced like the subscription page, but from any sellable item (not only those on the page).
    const { config } = await readStorefront();
    const wanted = [data.planItemId, ...data.extras.map((e) => e.itemId)].map((itemId) => ({ itemId, recommended: false, badge: "", highlights: [] }));
    const { entries } = await storefrontEntries({ ...config, intervals: "BOTH", items: wanted });
    const basket = { planItemId: data.planItemId, interval: data.interval, extras: data.extras };
    const priced = priceBasket(entries, basket);
    const now = new Date();
    const paidAt = data.receivedOn.getTime() > now.getTime() ? now : data.receivedOn;
    try {
      await runAsSystem(() => prisma.$transaction(async (tx) => {
        const decision = decide(await liveState(tx, organisationId), priced, basket, config.gstRateBasisPoints, now, true);
        if (data.amountPaise !== decision.totalPaise) {
          throw new BadRequestException({ code: "AMOUNT_MISMATCH", message: `This comes to ₹${(decision.totalPaise / 100).toFixed(2)} with GST at catalogue prices. Record the exact amount received; discounts are not supported yet.`, expectedPaise: decision.totalPaise });
        }
        const order = await tx.paymentOrder.create({ data: {
          organisationId, orderId: `zm_${randomBytes(12).toString("hex")}`, purpose: decision.purpose, method: "MANUAL", status: "PAID", paidAt,
          interval: data.interval, lines: decision.lines as unknown as Prisma.InputJsonValue, netPaise: decision.netPaise, gstPaise: decision.gstPaise, totalPaise: decision.totalPaise,
          gstRateBasisPoints: config.gstRateBasisPoints, subscriptionId: decision.subscriptionId, reference: data.reference, createdByUserId: actor.userId,
        } });
        const result = await applyOrder(tx, order, "admin", now);
        if (result === "applied") await issueInvoice(tx, order, now);
        await recordPlatformAudit(actor, { action: "platform.payment_recorded", targetType: "PaymentOrder", targetId: order.id, tenantId: organisationId, metadata: { orderId: order.orderId, purpose: decision.purpose, totalPaise: decision.totalPaise, reference: data.reference, receivedOn: paidAt.toISOString(), reason: data.reason, result } }, tx);
      }));
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ConflictException("A payment with this reference is already recorded for this organisation");
      throw error;
    }
    return this.get(actor, organisationId);
  }

  /**
   * Refunds a paid payment (payments.refund): online ones through Cashfree, recorded ones as paid
   * back by bank (with its reference). Never more than is left of it. The credit note is issued, and
   * the subscription ended if chosen, when the money is returned (at once for recorded refunds).
   */
  async refund(actor: Admin, organisationId: string, orderId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    const data = parse(RefundInput, input);
    const order = await this.db.client.paymentOrder.findFirst({ where: { orderId: String(orderId).slice(0, 45), organisationId } });
    if (!order) throw new NotFoundException();
    if (order.status !== "PAID") throw new ConflictException({ code: "NOT_REFUNDABLE", message: "Only a paid payment can be refunded" });
    if (order.method === "MANUAL" && !data.reference) throw new BadRequestException("Give the bank reference of the money paid back");
    if (order.method === "CASHFREE" && data.reference) throw new BadRequestException("Online payments are refunded through Cashfree: no reference is needed");
    if (order.method === "CASHFREE" && !cashfreeConfigured(order.mode!)) throw new ServiceUnavailableException({ code: "PAYMENTS_UNAVAILABLE", message: `Cashfree ${order.mode === "LIVE" ? "live" : "test"} keys are not set up on the server` });
    const { netPaise, gstPaise } = splitRefund(order, data.amountPaise);

    let refund;
    try {
      refund = await runAsSystem(() => prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "PaymentOrder" WHERE "id" = ${order.id}::uuid FOR UPDATE`;
        const { remainingPaise } = await refundedOf(tx, order.id, order.totalPaise);
        if (data.amountPaise > remainingPaise) throw new BadRequestException({ code: "REFUND_TOO_LARGE", message: `At most ${(remainingPaise / 100).toFixed(2)} rupees can still be refunded`, remainingPaise });
        const created = await tx.refund.create({ data: {
          organisationId, paymentOrderId: order.id, refundId: `zr_${randomBytes(10).toString("hex")}`, method: order.method, mode: order.mode,
          amountPaise: data.amountPaise, netPaise, gstPaise, reason: data.reason, reference: data.reference ?? null, endSubscription: data.endSubscription,
          requestedByUserId: actor.userId,
        } });
        // Paid back by bank already: done now, with its credit note.
        if (order.method === "MANUAL") await completeRefund(tx, created.id, new Date());
        await recordPlatformAudit(actor, { action: "platform.payment_refunded", targetType: "Refund", targetId: created.id, tenantId: organisationId, metadata: {
          orderId: order.orderId, refundId: created.refundId, method: order.method, amountPaise: data.amountPaise, endSubscription: data.endSubscription, reason: data.reason, reference: data.reference ?? null,
        } }, tx);
        return created;
      }));
    } catch (error) {
      // The database's own check (two refunds at once): never more than the payment.
      if (error instanceof Error && !(error instanceof BadRequestException) && /more than the payment/.test(error.message)) {
        throw new ConflictException({ code: "REFUND_TOO_LARGE", message: "That is more than is left of this payment: reload and try again" });
      }
      throw error;
    }
    const outcome = order.method === "CASHFREE" ? await sendCashfreeRefund(refund, order.orderId) : "succeeded";
    return { outcome, refundId: refund.refundId, view: await this.get(actor, organisationId) };
  }

  /** Reads a pending Cashfree refund back from Cashfree now. */
  async checkRefund(actor: Admin, organisationId: string, refundRowId: string) {
    await this.inScope(actor, organisationId);
    assertId(refundRowId);
    const refund = await this.db.client.refund.findFirst({ where: { id: refundRowId, organisationId }, select: { id: true } });
    if (!refund) throw new NotFoundException();
    const outcome = await reconcileRefund(refund.id);
    return { outcome, view: await this.get(actor, organisationId) };
  }

  /** One of the organisation's credit notes, as printed. */
  async creditNote(actor: Admin, organisationId: string, creditNoteId: string) {
    await this.inScope(actor, organisationId);
    assertId(creditNoteId);
    const note = await this.db.client.creditNote.findFirst({ where: { id: creditNoteId, organisationId }, include: { invoice: { select: { number: true, issuedAt: true } }, refund: { select: { method: true, reference: true, refundId: true, completedAt: true } } } });
    if (!note) throw new NotFoundException();
    return creditNoteView(note);
  }

  /** One of the organisation's invoices, as printed. */
  async invoice(actor: Admin, organisationId: string, invoiceId: string) {
    await this.inScope(actor, organisationId);
    assertId(invoiceId);
    const invoice = await this.db.client.invoice.findFirst({ where: { id: invoiceId, organisationId }, include: { paymentOrder: { select: { orderId: true, method: true, reference: true, paidAt: true, interval: true } } } });
    if (!invoice) throw new NotFoundException();
    return invoiceView(invoice);
  }

  /**
   * Issues invoices for applied payments that have none (paid before the seller's details were set).
   * Each is dated today, in its own transaction.
   */
  async issueMissingInvoices(actor: Admin, organisationId: string) {
    await this.inScope(actor, organisationId);
    if (!await readSeller(this.db.client)) throw new ConflictException({ code: "SELLER_DETAILS_MISSING", message: "Set up Zyva's invoice details (Settings) first" });
    const orders = await this.db.client.paymentOrder.findMany({ where: { organisationId, status: "PAID", NOT: { appliedAt: null }, invoice: null }, orderBy: { paidAt: "asc" }, take: 100 });
    const issued: string[] = [];
    for (const order of orders) {
      const invoice = await runAsSystem(() => prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "PaymentOrder" WHERE "id" = ${order.id}::uuid FOR UPDATE`;
        const made = await issueInvoice(tx, order);
        if (made) await recordPlatformAudit(actor, { action: "platform.invoice_issued", targetType: "Invoice", targetId: made.id, tenantId: organisationId, metadata: { number: made.number, orderId: order.orderId, late: true } }, tx);
        return made;
      }));
      if (invoice) issued.push(invoice.number);
    }
    return { issued };
  }

  /** Ends the live subscription now, or at the end of its period (when it has one). */
  async cancel(actor: Admin, organisationId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    const data = parse(CancelInput, input);
    const live = await this.live(organisationId);
    await this.db.client.$transaction(async (tx) => {
      if (data.atPeriodEnd) {
        if (!live.currentPeriodEnd) throw new BadRequestException("This subscription has no end date: cancel it now instead");
        if (live.cancelAtPeriodEnd) throw new BadRequestException("It is already set to end with its period");
        const updated = await tx.subscription.updateMany({ where: { id: live.id, status: live.status, cancelAtPeriodEnd: false }, data: { cancelAtPeriodEnd: true } });
        if (!updated.count) throw new ConflictException("The subscription changed meanwhile: reload and try again");
      } else {
        if (!canTransition(live.status, "CANCELLED")) throw new BadRequestException(`A ${live.status.toLowerCase()} subscription cannot be cancelled`);
        const updated = await tx.subscription.updateMany({ where: { id: live.id, status: live.status }, data: { status: "CANCELLED", endedAt: new Date() } });
        if (!updated.count) throw new ConflictException("The subscription changed meanwhile: reload and try again");
      }
      const action = data.atPeriodEnd ? "cancel_scheduled" : "cancelled";
      await tx.subscriptionChange.create({ data: { subscriptionId: live.id, organisationId, action, fromStatus: live.status, toStatus: data.atPeriodEnd ? live.status : "CANCELLED", reason: data.reason, actorUserId: actor.userId, metadata: data.atPeriodEnd ? { endsAt: live.currentPeriodEnd!.toISOString() } : {} } });
      await recordPlatformAudit(actor, { action: `platform.subscription_${action}`, targetType: "Subscription", targetId: live.id, tenantId: organisationId, metadata: { reason: data.reason, from: live.status } }, tx);
    });
    return this.get(actor, organisationId);
  }

  /** Adds a module, bundle or add-on to the live subscription. */
  async addItem(actor: Admin, organisationId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    const data = parse(AddItemInput, input);
    const live = await this.live(organisationId);
    const item = await this.sellableItem(data.itemId, ["MODULE", "BUNDLE", "ADDON"]);
    const current = await this.db.client.subscriptionItem.findMany({ where: { subscriptionId: live.id, removedAt: null }, include: { version: { select: { contents: true } } } });
    if (current.some((c) => c.itemId === item.id)) throw new BadRequestException(`${item.name} is already on this subscription`);
    const plan = current.find((c) => c.kind === "PLAN");
    this.assertNotIncluded(item, plan ? Contents.parse(plan.version.contents).moduleKeys : []);
    await this.db.client.$transaction(async (tx) => {
      const row = await this.addItemRow(tx, live.id, organisationId, item, data.quantity);
      await tx.subscriptionChange.create({ data: { subscriptionId: live.id, organisationId, action: "item_added", reason: data.reason, actorUserId: actor.userId, metadata: { code: item.code, quantity: data.quantity, subscriptionItemId: row.id } } });
      await recordPlatformAudit(actor, { action: "platform.subscription_item_added", targetType: "Subscription", targetId: live.id, tenantId: organisationId, metadata: { code: item.code, quantity: data.quantity, reason: data.reason } }, tx);
    });
    return this.get(actor, organisationId);
  }

  /** Removes an extra from the live subscription (the plan itself is changed, not removed). */
  async removeItem(actor: Admin, organisationId: string, subscriptionItemId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    assertId(subscriptionItemId);
    const data = parse(RemoveItemInput, input);
    const live = await this.live(organisationId);
    const row = await this.db.client.subscriptionItem.findFirst({ where: { id: subscriptionItemId, subscriptionId: live.id } });
    if (!row) throw new NotFoundException();
    if (row.kind === "PLAN") throw new BadRequestException("The plan cannot be removed: change the plan or cancel the subscription");
    if (row.removedAt) throw new BadRequestException("Already removed");
    await this.db.client.$transaction(async (tx) => {
      const updated = await tx.subscriptionItem.updateMany({ where: { id: row.id, removedAt: null }, data: { removedAt: new Date() } });
      if (!updated.count) throw new BadRequestException("Already removed");
      await tx.subscriptionChange.create({ data: { subscriptionId: live.id, organisationId, action: "item_removed", reason: data.reason, actorUserId: actor.userId, metadata: { code: row.code, subscriptionItemId: row.id } } });
      await recordPlatformAudit(actor, { action: "platform.subscription_item_removed", targetType: "Subscription", targetId: live.id, tenantId: organisationId, metadata: { code: row.code, reason: data.reason } }, tx);
    });
    return this.get(actor, organisationId);
  }

  // ---------- Helpers ----------

  private async live(organisationId: string) {
    const live = await this.db.client.subscription.findFirst({ where: { organisationId, status: { in: [...LIVE_STATUSES] } } });
    if (!live) throw new BadRequestException("This organisation has no live subscription");
    return live;
  }

  /** Active catalogue items with a published version (and their current price, for reference). */
  private async sellable(where: Prisma.CatalogueItemWhereInput = {}): Promise<Sellable[]> {
    const now = new Date();
    const items = await this.db.client.catalogueItem.findMany({
      where: { status: "ACTIVE", placeholder: false, versions: { some: { status: "PUBLISHED" } }, ...where },
      orderBy: [{ kind: "asc" }, { position: "asc" }],
      include: {
        versions: { where: { status: "PUBLISHED" }, select: { id: true, contents: true } },
        prices: { where: { effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }, orderBy: { interval: "asc" }, take: 1 },
      },
    });
    return items.map((i) => ({
      id: i.id, kind: i.kind, code: i.code, name: i.name, versionId: i.versions[0]!.id,
      moduleKeys: Contents.parse(i.versions[0]!.contents).moduleKeys,
      price: i.prices[0] ? { id: i.prices[0].id, amountPaise: i.prices[0].amountPaise, interval: i.prices[0].interval } : null,
    }));
  }

  private async sellableItem(id: string, kinds: Sellable["kind"][]) {
    const [item] = await this.sellable({ id });
    if (!item || !kinds.includes(item.kind)) throw new BadRequestException(`Choose an active ${kinds.length === 1 ? "plan" : "module, bundle or add-on"} with a published version`);
    return item;
  }

  /** A module or bundle whose modules the plan already has would be paid for twice. */
  private assertNotIncluded(item: Sellable, planModules: string[]) {
    if (item.kind !== "ADDON" && item.moduleKeys.every((m) => planModules.includes(m))) throw new BadRequestException(`${item.name} is already included in the plan`);
  }

  /** Trials and complimentary subscriptions charge nothing: the amount is 0 and no price is pinned. */
  private addItemRow(tx: Tx, subscriptionId: string, organisationId: string, item: Sellable, quantity: number) {
    return tx.subscriptionItem.create({ data: { subscriptionId, organisationId, itemId: item.id, versionId: item.versionId, kind: item.kind, code: item.code, name: item.name, quantity, unitAmountPaise: 0 } });
  }

  private async inScope(actor: Admin, organisationId: string) {
    assertId(organisationId);
    if (actor.organisationIds && !actor.organisationIds.includes(organisationId)) throw new NotFoundException();
    if (!await this.db.client.organisation.count({ where: { id: organisationId } })) throw new NotFoundException();
  }
}
