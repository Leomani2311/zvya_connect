// What a payment buys and what it does once paid, shared by online checkout (Cashfree) and by
// payments admins record by hand. Amounts always come from the catalogue here, never from a client.
import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import { prisma, runAsSystem, type Prisma } from "@zyva/database";
import { quote, type StorefrontEntry } from "../core/storefront.js";
import { addInterval, isPaidSource } from "../core/subscription-lifecycle.js";

type Tx = Prisma.TransactionClient;
export type Interval = "MONTHLY" | "ANNUAL";
export const LIVE = ["TRIALING", "ACTIVE", "PAST_DUE"] as const;
/** Renewing is offered from this many days before the period ends (and while past due). */
export const RENEW_WINDOW_DAYS = 15;
const log = new Logger("Payments");

export type OrderLine = {
  itemId: string; versionId: string; kind: StorefrontEntry["kind"]; code: string; name: string; quantity: number;
  priceId: string; unitAmountPaise: number; taxInclusive: boolean; netPaise: number; gstPaise: number; totalPaise: number;
};
export type Basket = { planItemId: string; interval: Interval; extras: Array<{ itemId: string; quantity: number }> };
/** CHANGE: what the charge for an upgrade was worked out from. */
export type ChangeBasis = {
  fromItems: Array<{ itemId: string; quantity: number }>; currentNetPaise: number; newNetPaise: number;
  periodStart: string; periodEnd: string; share: number; quotedAt: string;
};
export type Priced = { plan: StorefrontEntry; lines: OrderLine[]; netPaise: number; gstPaise: number; totalPaise: number };
export type Decision = {
  purpose: "NEW" | "RENEWAL" | "CHANGE"; subscriptionId: string | null; lines: OrderLine[];
  netPaise: number; gstPaise: number; totalPaise: number; basis: ChangeBasis | null;
  /** RENEWAL: when the new period starts (and the items switch, if they differ). */
  startsAt: Date | null;
};

const sum = (lines: OrderLine[], key: "netPaise" | "gstPaise" | "totalPaise") => lines.reduce((n, l) => n + l[key], 0);
const itemsKey = (items: Array<{ itemId: string; quantity: number }>) => items.map((i) => `${i.itemId}:${i.quantity}`).sort().join(",");
const day = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" });
const conflict = (code: string, message: string) => new ConflictException({ code, message });

/** The lines of a basket, at today's catalogue prices, from the entries on offer. */
export function priceBasket(entries: StorefrontEntry[], basket: Basket): Priced {
  const plan = entries.find((e) => e.itemId === basket.planItemId && e.kind === "PLAN");
  if (!plan) throw new BadRequestException("Choose a plan from the list");
  const lines: OrderLine[] = [line(plan, basket.interval, 1)];
  const seen = new Set<string>();
  for (const extra of basket.extras) {
    const entry = entries.find((e) => e.itemId === extra.itemId && e.kind !== "PLAN");
    if (!entry) throw new BadRequestException("Choose extras from the list");
    if (seen.has(entry.itemId)) throw new BadRequestException(`${entry.name} is listed twice`);
    seen.add(entry.itemId);
    if (entry.kind !== "ADDON" && entry.contents.moduleKeys.every((m) => plan.contents.moduleKeys.includes(m))) throw new BadRequestException(`${entry.name} is already included in ${plan.name}`);
    lines.push(line(entry, basket.interval, entry.kind === "ADDON" ? extra.quantity : 1));
  }
  return { plan, lines, netPaise: sum(lines, "netPaise"), gstPaise: sum(lines, "gstPaise"), totalPaise: sum(lines, "totalPaise") };
}

function line(entry: StorefrontEntry, interval: Interval, quantity: number): OrderLine {
  const q = entry.quotes.find((x) => x.interval === interval);
  if (!q) throw new BadRequestException(`${entry.name} isn't offered ${interval === "MONTHLY" ? "monthly" : "yearly"}`);
  return {
    itemId: entry.itemId, versionId: entry.versionId, kind: entry.kind, code: entry.code, name: entry.name, quantity,
    priceId: q.priceId, unitAmountPaise: q.amountPaise, taxInclusive: q.taxInclusive,
    netPaise: q.netPaise * quantity, gstPaise: q.gstPaise * quantity, totalPaise: q.totalPaise * quantity,
  };
}

type LiveSubscription = Prisma.SubscriptionGetPayload<{ include: { items: true } }>;

/** The organisation's live subscription with its current items, and a renewal still to switch items. */
export async function liveState(db: Tx | typeof prisma, organisationId: string) {
  const live = await db.subscription.findFirst({ where: { organisationId, status: { in: [...LIVE] } }, include: { items: { where: { removedAt: null } } } });
  const pending = live ? await db.paymentOrder.findFirst({ where: { subscriptionId: live.id, status: "PAID", switchAt: { not: null }, switchedAt: null }, select: { switchAt: true } }) : null;
  return { live, pendingSwitchAt: pending?.switchAt ?? null };
}

/**
 * What paying for this basket would be, for the organisation as it is now:
 * - no paid subscription (none, a trial, or one that ended): NEW;
 * - paid, in the renewal window or past due: RENEWAL, with any plan, extras and period, from the
 *   end of the paid period (the items switch then);
 * - paid, mid-period, worth more per period in the same billing period: CHANGE, charged the
 *   difference for the share of the period left;
 * - anything smaller, or another billing period, mid-period: at renewal.
 * `admin`: a payment an admin records, which may renew at any time and never prorates.
 */
export function decide(state: { live: LiveSubscription | null; pendingSwitchAt: Date | null }, priced: Priced, basket: Basket, gstRateBasisPoints: number, now: Date, admin = false): Decision {
  const { live, pendingSwitchAt } = state;
  const full = { lines: priced.lines, netPaise: priced.netPaise, gstPaise: priced.gstPaise, totalPaise: priced.totalPaise, basis: null };
  if (!live || live.status === "TRIALING") return { purpose: "NEW", subscriptionId: null, startsAt: null, ...full };
  if (live.source === "COMPLIMENTARY") {
    throw conflict("PLAN_CHANGE_UNAVAILABLE", admin ? "This organisation has a complimentary plan: cancel it first" : "You have a complimentary plan from Zyva. Contact Zyva to change it.");
  }
  if (!isPaidSource(live.source) || !live.currentPeriodEnd || !live.interval) throw conflict("PLAN_CHANGE_UNAVAILABLE", "This subscription can't be paid for online. Contact Zyva.");
  if (pendingSwitchAt) throw conflict("ALREADY_RENEWED", `${admin ? "A renewal is" : "You've renewed, and your changes are"} already paid for, from ${day(pendingSwitchAt)}. ${admin ? "" : "Contact Zyva to change them."}`.trim());
  const end = live.currentPeriodEnd;
  const renewFrom = new Date(end.getTime() - RENEW_WINDOW_DAYS * 86_400_000);
  const startsAt = live.status === "ACTIVE" && end > now ? end : now;
  if (admin || live.status === "PAST_DUE" || now >= renewFrom) return { purpose: "RENEWAL", subscriptionId: live.id, startsAt, ...full };

  const current = live.items.map((i) => ({ itemId: i.itemId, quantity: i.quantity }));
  const wanted = priced.lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity }));
  if (basket.interval === live.interval && itemsKey(current) === itemsKey(wanted)) {
    throw conflict("ALREADY_PAID", `You have paid until ${day(end)}. You can renew from ${day(renewFrom)}.`);
  }
  if (basket.interval !== live.interval) throw conflict("CHANGE_AT_RENEWAL", `Switching between monthly and yearly happens when you renew, from ${day(renewFrom)}.`);
  // What the current items cost per period, at the prices they were bought at.
  const currentNet = live.items.reduce((n, i) => n + quote({ id: i.priceId ?? "-", interval: live.interval!, amountPaise: i.unitAmountPaise, taxInclusive: i.taxInclusive }, gstRateBasisPoints).netPaise * i.quantity, 0);
  if (priced.netPaise <= currentNet) throw conflict("CHANGE_AT_RENEWAL", `Moving to a smaller plan or removing extras happens when you renew, from ${day(renewFrom)}. You keep everything you have until then.`);
  // The share of the paid time left: from now to the end, over the latest paid period (which may
  // start in the future when the next period is already paid for, so the share can pass 1).
  const length = end.getTime() - live.currentPeriodStart.getTime();
  const share = Math.max(0, end.getTime() - now.getTime()) / length;
  const netCharge = Math.round((priced.netPaise - currentNet) * share);
  const gstCharge = Math.round(netCharge * gstRateBasisPoints / 10_000);
  if (netCharge + gstCharge < 100) throw conflict("CHANGE_AT_RENEWAL", `The difference for the time left is under ₹1. Choose it when you renew, from ${day(renewFrom)}.`);
  return {
    purpose: "CHANGE", subscriptionId: live.id, startsAt: null, lines: priced.lines,
    netPaise: netCharge, gstPaise: gstCharge, totalPaise: netCharge + gstCharge,
    basis: { fromItems: current, currentNetPaise: currentNet, newNetPaise: priced.netPaise, periodStart: live.currentPeriodStart.toISOString(), periodEnd: end.toISOString(), share: Math.round(share * 1e6) / 1e6, quotedAt: now.toISOString() },
  };
}

/** Removes the subscription's current items and adds the order's lines in their place. */
export async function replaceItems(tx: Tx, subscription: { id: string; organisationId: string }, lines: OrderLine[], now: Date) {
  await tx.subscriptionItem.updateMany({ where: { subscriptionId: subscription.id, removedAt: null }, data: { removedAt: now } });
  for (const l of lines) await tx.subscriptionItem.create({ data: itemRow(subscription, l) });
}
const itemRow = (s: { id: string; organisationId: string }, l: OrderLine) => ({
  subscriptionId: s.id, organisationId: s.organisationId, itemId: l.itemId, versionId: l.versionId, kind: l.kind, code: l.code, name: l.name,
  quantity: l.quantity, priceId: l.priceId, unitAmountPaise: l.unitAmountPaise, taxInclusive: l.taxInclusive,
});

type Order = Prisma.PaymentOrderGetPayload<object>;

/**
 * Applies a paid order, inside the caller's transaction with the order row locked and marked PAID.
 * Returns "applied", or "paid_needs_attention" after recording why it could not be applied (the
 * money is recorded either way; a person decides what it buys).
 */
export async function applyOrder(tx: Tx, order: Order, via: string, now = new Date()): Promise<"applied" | "paid_needs_attention"> {
  const lines = order.lines as unknown as OrderLine[];
  // Lock the organisation's live subscription, so two payments cannot both act on it.
  await tx.$queryRaw`SELECT 1 FROM "Subscription" WHERE "organisationId" = ${order.organisationId}::uuid AND "status" IN ('TRIALING', 'ACTIVE', 'PAST_DUE') FOR UPDATE`;
  const { live, pendingSwitchAt } = await liveState(tx, order.organisationId);
  const reason = order.method === "MANUAL" ? `Payment recorded by Zyva, reference ${order.reference}` : `Paid online, order ${order.orderId}`;
  const meta = { orderId: order.orderId, totalPaise: order.totalPaise, method: order.method, via };
  const actor = order.createdByUserId;
  const attention = async (problem: string) => {
    await tx.paymentOrder.update({ where: { id: order.id }, data: { problem: problem.slice(0, 500) } });
    log.error({ msg: "paid order not applied", orderId: order.orderId, problem });
    return "paid_needs_attention" as const;
  };
  const sameLive = live && live.id === order.subscriptionId && isPaidSource(live.source);
  let subscriptionId: string;
  let action: string;

  if (order.purpose === "CHANGE") {
    const basis = order.basis as unknown as ChangeBasis;
    if (!sameLive || live!.status !== "ACTIVE" || live!.currentPeriodEnd?.toISOString() !== basis.periodEnd || pendingSwitchAt
      || itemsKey(live!.items.map((i) => ({ itemId: i.itemId, quantity: i.quantity }))) !== itemsKey(basis.fromItems)) {
      return attention("The subscription changed after this upgrade was priced: not applied automatically");
    }
    await replaceItems(tx, live!, lines, now);
    await tx.subscriptionChange.create({ data: { subscriptionId: live!.id, organisationId: order.organisationId, action: "changed", fromStatus: "ACTIVE", toStatus: "ACTIVE", reason, actorUserId: actor, metadata: { ...meta, items: lines.map((l) => ({ code: l.code, quantity: l.quantity })) } } });
    subscriptionId = live!.id;
    action = "billing.subscription_changed";
  } else if (order.purpose === "RENEWAL" && sameLive && !pendingSwitchAt) {
    const s = live!;
    const start = s.status === "ACTIVE" && s.currentPeriodEnd && s.currentPeriodEnd > now ? s.currentPeriodEnd : now;
    const end = addInterval(start, order.interval);
    const differs = order.interval !== s.interval || itemsKey(s.items.map((i) => ({ itemId: i.itemId, quantity: i.quantity }))) !== itemsKey(lines);
    const switchNow = differs && start.getTime() === now.getTime();
    await tx.subscription.update({ where: { id: s.id }, data: { status: "ACTIVE", currentPeriodStart: start, currentPeriodEnd: end, cancelAtPeriodEnd: false, ...(switchNow ? { interval: order.interval } : {}) } });
    if (switchNow) await replaceItems(tx, s, lines, now);
    if (differs && !switchNow) await tx.paymentOrder.update({ where: { id: order.id }, data: { switchAt: start } });
    await tx.subscriptionChange.create({ data: { subscriptionId: s.id, organisationId: order.organisationId, action: "renewed", fromStatus: s.status, toStatus: "ACTIVE", reason, actorUserId: actor, metadata: { ...meta, periodEnd: end.toISOString(), ...(differs ? { itemsSwitch: switchNow ? "now" : start.toISOString() } : {}) } } });
    subscriptionId = s.id;
    action = "billing.subscription_renewed";
  } else {
    // NEW (or a renewal of a subscription that has since ended: it starts afresh).
    if (live && live.status !== "TRIALING") {
      return attention(`Paid while subscription ${live.id} (${live.source.toLowerCase()}, ${live.status.toLowerCase()}) was live: not applied automatically`);
    }
    if (live) {
      await tx.subscription.update({ where: { id: live.id }, data: { status: "CANCELLED", endedAt: now } });
      await tx.subscriptionChange.create({ data: { subscriptionId: live.id, organisationId: order.organisationId, action: "cancelled", fromStatus: "TRIALING", toStatus: "CANCELLED", reason: "Replaced by a paid subscription", actorUserId: actor, metadata: meta } });
    }
    const end = addInterval(now, order.interval);
    const created = await tx.subscription.create({ data: { organisationId: order.organisationId, status: "ACTIVE", source: order.method === "MANUAL" ? "MANUAL" : "ONLINE", interval: order.interval, currentPeriodStart: now, currentPeriodEnd: end, createdByUserId: actor } });
    for (const l of lines) await tx.subscriptionItem.create({ data: itemRow(created, l) });
    await tx.subscriptionChange.create({ data: { subscriptionId: created.id, organisationId: order.organisationId, action: "created", toStatus: "ACTIVE", reason, actorUserId: actor, metadata: { ...meta, periodEnd: end.toISOString() } } });
    subscriptionId = created.id;
    action = "billing.subscription_paid";
  }
  await tx.paymentOrder.update({ where: { id: order.id }, data: { appliedAt: now, ...(order.subscriptionId ? {} : { subscriptionId }) } });
  await tx.auditLog.create({ data: { organisationId: order.organisationId, actorUserId: actor, action, objectType: "Subscription", objectId: subscriptionId, metadata: meta } });
  return "applied";
}

/**
 * Renewals paid with different items switch them when the new period starts. Run by the sweeper;
 * each in its own transaction with the order locked, so safe to run twice at once.
 */
export async function switchDueRenewals(now = new Date(), batch = 100, only?: string[]) {
  const due = await runAsSystem(() => prisma.paymentOrder.findMany({
    where: { status: "PAID", switchAt: { lte: now }, switchedAt: null, ...(only ? { organisationId: { in: only } } : {}) },
    select: { id: true }, orderBy: { switchAt: "asc" }, take: batch,
  }));
  let switched = 0;
  for (const { id } of due) {
    const done = await runAsSystem(() => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "PaymentOrder" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const order = await tx.paymentOrder.findUniqueOrThrow({ where: { id } });
      if (order.switchedAt) return false;
      const live = order.subscriptionId ? await tx.subscription.findFirst({ where: { id: order.subscriptionId, status: { in: [...LIVE] } } }) : null;
      if (live) {
        await replaceItems(tx, live, order.lines as unknown as OrderLine[], now);
        await tx.subscription.update({ where: { id: live.id }, data: { interval: order.interval } });
        await tx.subscriptionChange.create({ data: { subscriptionId: live.id, organisationId: order.organisationId, action: "items_switched", fromStatus: live.status, toStatus: live.status, reason: "The renewed period started with the items paid for", actorUserId: null, metadata: { orderId: order.orderId } } });
      }
      // Ended meanwhile: nothing to switch, but never look at it again.
      await tx.paymentOrder.update({ where: { id }, data: { switchedAt: now } });
      return Boolean(live);
    }));
    if (done) switched++;
  }
  return switched;
}

/** A stable id for "this reminder for this period", so each is queued at most once. */
export function reminderJobId(subscriptionId: string, periodEnd: Date, stage: string) {
  const h = createHash("sha256").update(`billing-reminder|${subscriptionId}|${periodEnd.toISOString()}|${stage}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(8 + (parseInt(h[16]!, 16) % 4)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export type ReminderStage = "week" | "day" | "grace";

/**
 * Queues renewal reminders for paid subscriptions: a week before the period ends, the day before,
 * and once in the grace period. Each (subscription, period, stage) is queued once. Skipped when
 * email is not set up.
 */
export async function queueRenewalReminders(now = new Date(), only?: string[]) {
  if (!process.env.EMAIL_FROM) return 0;
  const week = new Date(now.getTime() + 7 * 86_400_000);
  const subs = await runAsSystem(() => prisma.subscription.findMany({
    where: {
      source: { in: ["MANUAL", "ONLINE"] }, cancelAtPeriodEnd: false,
      OR: [{ status: "ACTIVE", currentPeriodEnd: { gt: now, lte: week } }, { status: "PAST_DUE" }],
      ...(only ? { organisationId: { in: only } } : {}),
    },
    select: { id: true, organisationId: true, status: true, currentPeriodEnd: true }, take: 500,
  }));
  const jobs = subs.filter((s) => s.currentPeriodEnd).map((s) => {
    const end = s.currentPeriodEnd!;
    const stage: ReminderStage = s.status === "PAST_DUE" ? "grace" : end.getTime() - now.getTime() <= 86_400_000 ? "day" : "week";
    return { id: reminderJobId(s.id, end, stage), organisationId: s.organisationId, type: "email.billing_reminder", payload: { subscriptionId: s.id, periodEnd: end.toISOString(), stage } };
  });
  if (!jobs.length) return 0;
  const { count } = await runAsSystem(() => prisma.outboxJob.createMany({ data: jobs, skipDuplicates: true }));
  return count;
}
