// Paying online with Cashfree (Sprint 5e-1), against a simulated Cashfree: the amount is the
// server's, nothing is switched on before Cashfree confirms, a webhook needs a valid signature and
// is applied once, and one organisation cannot see or pay for another's orders.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { CashfreeError, rupeesToPaise, useCashfreeClient, type CashfreeClient, type CashfreeOrder, type CreateOrderInput } from "../src/modules/core/cashfree.js";
import { STOREFRONT_KEY } from "../src/modules/core/storefront.js";
import { subscriptionTerms } from "../src/modules/core/subscription-terms.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const SECRET = "cf-test-secret-for-signing";
const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
/** Each request from its own address, so the per-client rate limits do not mix tests up. */
const freshIp = () => `10.73.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
const TAG = `p${randomUUID().slice(0, 6)}`;
let app: INestApplication;
let baseUrl: string;

// ---------- A simulated Cashfree ----------
type Remote = { orderId: string; amountPaise: number; status: string; currency: string };
const remote = new Map<string, Remote>();
const created: CreateOrderInput[] = [];
let failCreate = false;
const fake: CashfreeClient = {
  async createOrder(_mode, input) {
    if (failCreate) throw new CashfreeError("Cashfree down", 500, "internal_error");
    created.push(input);
    remote.set(input.orderId, { orderId: input.orderId, amountPaise: rupeesToPaise(input.amountRupees), status: "ACTIVE", currency: "INR" });
    return view(remote.get(input.orderId)!, `session_${input.orderId}`);
  },
  async getOrder(_mode, orderId) {
    const r = remote.get(orderId);
    if (!r) throw new CashfreeError("order not found", 404, "order_not_found");
    return view(r, null);
  },
};
const view = (r: Remote, session: string | null): CashfreeOrder => ({ cfOrderId: `cf_${r.orderId}`, orderId: r.orderId, orderStatus: r.status, amountPaise: r.amountPaise, currency: r.currency, paymentSessionId: session });
/** The customer paid at Cashfree (what Cashfree's API will now report). */
const pay = (orderId: string, over: Partial<Remote> = {}) => remote.set(orderId, { ...remote.get(orderId)!, status: "PAID", ...over });

// ---------- HTTP ----------
type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string }, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, { method, headers: { cookie: who.cookie, [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}
function ok(result: Result, what: string) {
  assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
  return result.body;
}
let eventNo = 0;
async function webhook(payload: unknown, options: { secret?: string; key?: string; timestamp?: string; signature?: string } = {}) {
  const raw = JSON.stringify(payload);
  const timestamp = options.timestamp ?? String(Date.now());
  const signature = options.signature ?? createHmac("sha256", options.secret ?? SECRET).update(timestamp + raw).digest("base64");
  const response = await fetch(`${baseUrl}/webhooks/cashfree`, { method: "POST", headers: { "content-type": "application/json", [IP_HEADER]: freshIp(), "x-webhook-signature": signature, "x-webhook-timestamp": timestamp, "x-idempotency-key": options.key ?? `evt-${TAG}-${++eventNo}` }, body: raw });
  return { status: response.status, body: await response.json().catch(() => undefined) };
}
const success = (orderId: string) => ({ type: "PAYMENT_SUCCESS_WEBHOOK", data: { order: { order_id: orderId, order_amount: 1, order_currency: "INR" }, payment: { cf_payment_id: 555001, payment_status: "SUCCESS" } } });

// ---------- Catalogue and subscription page ----------
async function sellable(kind: "PLAN" | "MODULE" | "ADDON", monthlyPaise: number, moduleKeys: string[] = [], annualPaise?: number) {
  const prices = [{ interval: "MONTHLY" as const, amountPaise: monthlyPaise }, ...(annualPaise ? [{ interval: "ANNUAL" as const, amountPaise: annualPaise }] : [])]
    .map((p) => ({ ...p, taxInclusive: false, effectiveFrom: new Date(Date.now() - 1000) }));
  return runAsSystem(() => prisma.catalogueItem.create({ data: {
    kind, code: `${TAG}-${randomUUID().slice(0, 6)}`, name: `Pay ${kind.toLowerCase()}`, status: "ACTIVE",
    versions: { create: { version: 1, status: "PUBLISHED", publishedAt: new Date(), contents: { moduleKeys, featureKeys: [], limits: {} } } },
    prices: { create: prices },
  } }));
}
let plan: { id: string };
let other: { id: string };
let module: { id: string };
let addon: { id: string };
let hidden: { id: string };
let saved: { value: unknown } | null;
const page = (over: Record<string, unknown> = {}) => ({
  enabled: true, headline: "Plans", description: "", termsNote: "", intervals: "BOTH", annualSavingsLabel: "", checkout: "SELF_SERVE", contactEmail: "sales@zyva.test",
  gstRateBasisPoints: 1800, payments: { enabled: true, mode: "TEST" },
  items: [plan, other, module, addon].map((i) => ({ itemId: i.id, recommended: false, badge: "", highlights: [] })), ...over,
});
const setPage = (config: unknown) => runAsSystem(async () => {
  await prisma.platformSetting.deleteMany({ where: { key: STOREFRONT_KEY } });
  await prisma.platformSetting.create({ data: { key: STOREFRONT_KEY, value: config as object } });
});

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  process.env.CASHFREE_TEST_APP_ID = "cf-test-app";
  process.env.CASHFREE_TEST_SECRET_KEY = SECRET;
  delete process.env.CASHFREE_LIVE_APP_ID;
  delete process.env.CASHFREE_LIVE_SECRET_KEY;
  useCashfreeClient(fake);
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  saved = await runAsSystem(() => prisma.platformSetting.findUnique({ where: { key: STOREFRONT_KEY }, select: { value: true } }));
  plan = await sellable("PLAN", 99_900, ["campaigns"]);
  other = await sellable("PLAN", 299_900);
  module = await sellable("MODULE", 49_900, ["campaigns"]);
  addon = await sellable("ADDON", 10_000);
  hidden = await sellable("PLAN", 100);
});
beforeEach(async () => { failCreate = false; await setPage(page()); });

after(async () => {
  await app?.close();
  useCashfreeClient(null);
  await runAsSystem(async () => {
    await prisma.platformSetting.deleteMany({ where: { key: STOREFRONT_KEY } });
    if (saved) await prisma.platformSetting.create({ data: { key: STOREFRONT_KEY, value: saved.value as object } });
  });
  await cleanupTenants();
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" DISABLE TRIGGER zyva_catalogue_version_frozen`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CataloguePrice" DISABLE TRIGGER zyva_price_immutable`);
    await tx.$executeRawUnsafe(`DELETE FROM "CataloguePrice" WHERE "itemId" IN (SELECT "id" FROM "CatalogueItem" WHERE "code" LIKE $1)`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueVersion" WHERE "itemId" IN (SELECT "id" FROM "CatalogueItem" WHERE "code" LIKE $1)`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueItem" WHERE "code" LIKE $1`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" ENABLE TRIGGER zyva_catalogue_version_frozen`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CataloguePrice" ENABLE TRIGGER zyva_price_immutable`);
  }));
  for (const k of ["CASHFREE_TEST_APP_ID", "CASHFREE_TEST_SECRET_KEY", "CLIENT_IP_HEADER"]) delete process.env[k];
  await prisma.$disconnect();
});

const checkout = (who: Tenant, body: Record<string, unknown> = {}) => call(who, "POST", `/organisations/${who.organisationId}/billing/checkout`, { planItemId: plan.id, interval: "MONTHLY", phone: "98765 43210", ...body });
const subscriptions = (t: Tenant) => runAsSystem(() => prisma.subscription.findMany({ where: { organisationId: t.organisationId }, include: { items: true }, orderBy: { createdAt: "asc" } }));
const trialFor = (t: Tenant) => runAsSystem(() => prisma.subscription.create({ data: { organisationId: t.organisationId, status: "TRIALING", source: "TRIAL", currentPeriodStart: new Date(), currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000), trialEndsAt: new Date(Date.now() + 20 * 86_400_000) } }));

describe("starting a payment", () => {
  test("the server works out the amount from the catalogue; the same checkout twice gives the same order", async () => {
    const t = await createTenant("PayStart");
    const first = ok(await checkout(t, { extras: [{ itemId: addon.id, quantity: 2 }] }), "checkout");
    // Plan 999.00 + GST 179.82, plus 2 × (100.00 + 18.00).
    assert.equal(first.mode, "sandbox");
    assert.match(first.paymentSessionId, /^session_zc_/);
    assert.equal(first.totalPaise, 117_882 + 2 * 11_800);
    const sent = created.find((c) => c.orderId === first.orderId)!;
    assert.equal(sent.amountRupees, "1414.82");
    assert.equal(sent.customer.phone, "9876543210");
    assert.equal(sent.idempotencyKey.length, 36, "the order row's id");
    assert.match(sent.returnUrl, /\/settings\/billing\?order=\{order_id\}$/);
    const again = ok(await checkout(t, { extras: [{ itemId: addon.id, quantity: 2 }] }), "again");
    assert.equal(again.orderId, first.orderId, "not a second Cashfree order");
    assert.deepEqual((await subscriptions(t)), [], "nothing is switched on before payment");
    assert.equal((await subscriptionTerms(t.organisationId)).state, "none");
  });

  test("a client-sent total is refused", async () => {
    const t = await createTenant("PayTotal");
    assert.equal((await checkout(t, { totalPaise: 1 })).status, 400);
  });

  test("refuses what the subscription page does not sell, or sells twice", async () => {
    const t = await createTenant("PayRefuse");
    const cases: Array<[string, Record<string, unknown>]> = [
      ["a plan not on the page", { planItemId: hidden.id }],
      ["an add-on as the plan", { planItemId: addon.id }],
      ["a module the plan already includes", { extras: [{ itemId: module.id }] }],
      ["an extra listed twice", { extras: [{ itemId: addon.id }, { itemId: addon.id }] }],
      ["a period with no price", { interval: "ANNUAL" }],
      ["a phone that is not a mobile number", { phone: "12345" }],
    ];
    for (const [what, body] of cases) assert.equal((await checkout(t, body)).status, 400, what);
  });

  test("off unless the page offers self-serve payment and the server has keys for the mode", async () => {
    const t = await createTenant("PayOff");
    await setPage(page({ payments: { enabled: false, mode: "TEST" } }));
    assert.equal((await checkout(t)).body.code, "PAYMENTS_OFF");
    await setPage(page({ checkout: "CONTACT_SALES" }));
    assert.equal((await checkout(t)).status, 409);
    await setPage(page({ payments: { enabled: true, mode: "LIVE" } }));
    assert.equal((await checkout(t)).status, 503, "no live keys");
    await setPage(page());
    const overview = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing`), "overview");
    assert.equal(overview.storefront.paymentsAvailable, true);
    assert.equal(JSON.stringify(overview).includes(SECRET), false, "the key never reaches the browser");
  });

  test("only members with billing.manage, and only for their own organisation", async () => {
    const t = await createTenant("PayWho");
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await checkout(agent)).status, 403);
    const stranger = await createTenant("PayStranger");
    assert.notEqual((await call(stranger, "POST", `/organisations/${t.organisationId}/billing/checkout`, { planItemId: plan.id, interval: "MONTHLY", phone: "9876543210" })).status, 200);
  });

  test("when Cashfree cannot create the order: 502, and the order is closed", async () => {
    const t = await createTenant("PayDown");
    failCreate = true;
    const r = await checkout(t);
    assert.equal(r.status, 502);
    assert.equal(r.body.code, "PAYMENT_PROVIDER_ERROR");
    const orders = await runAsSystem(() => prisma.paymentOrder.findMany({ where: { organisationId: t.organisationId } }));
    assert.deepEqual(orders.map((o) => o.status), ["CANCELLED"]);
  });
});

describe("confirming a payment", () => {
  test("webhooks need a valid, recent signature", async () => {
    const t = await createTenant("PaySig");
    const { orderId } = ok(await checkout(t), "checkout");
    pay(orderId);
    assert.equal((await webhook(success(orderId), { secret: "wrong" })).status, 401);
    assert.equal((await webhook(success(orderId), { signature: "" })).status, 401);
    assert.equal((await webhook(success(orderId), { timestamp: String(Date.now() - 5 * 86_400_000) })).status, 401, "a replay from days ago");
    assert.deepEqual(await subscriptions(t), [], "nothing applied by unsigned calls");
  });

  test("a success is only taken from Cashfree's own order status, for exactly the order's amount", async () => {
    const t = await createTenant("PayCheck");
    const { orderId } = ok(await checkout(t), "checkout");
    // Signed, but Cashfree's API still says the order is open.
    assert.equal((await webhook(success(orderId))).status, 200);
    assert.deepEqual(await subscriptions(t), []);
    // Cashfree says paid, but a different amount.
    pay(orderId, { amountPaise: 100 });
    assert.equal((await webhook(success(orderId))).status, 200);
    assert.deepEqual(await subscriptions(t), [], "a mismatch is never applied");
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.equal(order.status, "CREATED");
    assert.match(order.problem ?? "", /INR 1178.82/);
  });

  test("a confirmed payment replaces the trial with a paid subscription, once", async () => {
    const t = await createTenant("PayApply");
    const trial = await trialFor(t);
    const { orderId } = ok(await checkout(t, { extras: [{ itemId: addon.id, quantity: 3 }] }), "checkout");
    pay(orderId);
    const key = `evt-${TAG}-repeat`;
    assert.equal((await webhook(success(orderId), { key })).status, 200);
    assert.deepEqual((await webhook(success(orderId), { key })).body, { received: true, duplicate: true }, "the same event again is ignored");
    await webhook(success(orderId)); // a different event for the same order
    await Promise.all([webhook(success(orderId)), call(t, "GET", `/organisations/${t.organisationId}/billing/orders/${orderId}`)]);

    const subs = await subscriptions(t);
    assert.deepEqual(subs.map((s) => [s.source, s.status]), [["TRIAL", "CANCELLED"], ["ONLINE", "ACTIVE"]]);
    assert.equal(subs[0]!.id, trial.id);
    const paid = subs[1]!;
    assert.equal(paid.interval, "MONTHLY");
    assert.deepEqual(paid.items.map((i) => [i.kind, i.quantity]).sort(), [["ADDON", 3], ["PLAN", 1]]);
    const days = (paid.currentPeriodEnd!.getTime() - paid.currentPeriodStart.getTime()) / 86_400_000;
    assert.ok(days >= 28 && days <= 31, `a month: ${days}`);
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.deepEqual([order.status, order.subscriptionId, Boolean(order.appliedAt), order.cfPaymentId], ["PAID", paid.id, true, "555001"]);
    assert.equal(await runAsSystem(() => prisma.auditLog.count({ where: { organisationId: t.organisationId, action: "billing.subscription_paid" } })), 1);
    assert.equal((await subscriptionTerms(t.organisationId)).state, "in_force");

    const status = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/orders/${orderId}`), "status");
    assert.deepEqual([status.status, status.applied, status.needsAttention], ["PAID", true, false]);
    const list = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/orders`), "list");
    assert.equal(list.data[0].orderId, orderId);
    assert.equal(JSON.stringify(list).includes("session_"), false, "no Cashfree session tokens in the list");
  });

  test("coming back from Cashfree confirms the payment without waiting for the webhook", async () => {
    const t = await createTenant("PayReturn");
    const { orderId } = ok(await checkout(t), "checkout");
    const before = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/orders/${orderId}`), "before");
    assert.deepEqual([before.status, before.applied], ["CREATED", false]);
    pay(orderId);
    const after = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/orders/${orderId}`), "after");
    assert.deepEqual([after.status, after.applied], ["PAID", true]);
  });

  test("failed and abandoned payments are recorded and switch nothing on", async () => {
    const t = await createTenant("PayFail");
    const { orderId } = ok(await checkout(t), "checkout");
    await webhook({ type: "PAYMENT_FAILED_WEBHOOK", data: { order: { order_id: orderId }, payment: { cf_payment_id: 1, payment_status: "FAILED" } } });
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.equal(order.status, "FAILED");
    assert.deepEqual(await subscriptions(t), []);
    // A later attempt at the same order can still succeed.
    pay(orderId);
    await webhook(success(orderId));
    assert.equal((await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }))).status, "PAID");
  });

  test("paid after the order was closed here: flagged for a person, never applied, and the webhook still answers 200", async () => {
    const t = await createTenant("PayLate");
    const { orderId } = ok(await checkout(t), "checkout");
    await runAsSystem(() => prisma.paymentOrder.update({ where: { orderId }, data: { status: "EXPIRED" } }));
    pay(orderId);
    assert.equal((await webhook(success(orderId))).status, 200);
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.equal(order.status, "EXPIRED");
    assert.match(order.problem ?? "", /refund or apply by hand/);
    assert.deepEqual(await subscriptions(t), []);
  });

  test("another organisation's order cannot be looked at", async () => {
    const t = await createTenant("PayMine");
    const { orderId } = ok(await checkout(t), "checkout");
    const stranger = await createTenant("PayNosy");
    assert.equal((await call(stranger, "GET", `/organisations/${stranger.organisationId}/billing/orders/${orderId}`)).status, 404);
    assert.equal(ok(await call(stranger, "GET", `/organisations/${stranger.organisationId}/billing/orders`), "list").data.length, 0);
  });
});

describe("renewing and the limits of 5e-1", () => {
  test("renewing the same plan extends from the end of the paid period; too early is refused", async () => {
    const t = await createTenant("PayRenew");
    const { orderId } = ok(await checkout(t), "checkout");
    pay(orderId);
    await webhook(success(orderId));
    assert.equal((await checkout(t)).body.code, "ALREADY_PAID", "a month left: nothing to pay yet");

    const [paid] = await subscriptions(t);
    const end = new Date(Date.now() + 10 * 86_400_000);
    await runAsSystem(() => prisma.subscription.update({ where: { id: paid!.id }, data: { currentPeriodEnd: end } }));
    const renewal = ok(await checkout(t), "renewal");
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId: renewal.orderId } }));
    assert.deepEqual([order.purpose, order.subscriptionId], ["RENEWAL", paid!.id]);
    pay(renewal.orderId);
    await webhook(success(renewal.orderId));
    const [renewed, ...rest] = await subscriptions(t);
    assert.equal(rest.length, 0, "the same subscription, not a new one");
    assert.equal(renewed!.currentPeriodStart.getTime(), end.getTime(), "from where the paid period ended");
    assert.ok(renewed!.currentPeriodEnd!.getTime() - end.getTime() >= 28 * 86_400_000);
  });

  test("a different plan, or a complimentary subscription, is not changed online yet", async () => {
    const t = await createTenant("PayChange");
    const { orderId } = ok(await checkout(t), "checkout");
    pay(orderId);
    await webhook(success(orderId));
    assert.equal((await checkout(t, { planItemId: other.id })).body.code, "PLAN_CHANGE_UNAVAILABLE");

    const comp = await createTenant("PayComp");
    const version = await runAsSystem(() => prisma.catalogueVersion.findFirstOrThrow({ where: { itemId: plan.id } }));
    await runAsSystem(() => prisma.$transaction(async (tx) => {
      const s = await tx.subscription.create({ data: { organisationId: comp.organisationId, status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodStart: new Date() } });
      await tx.subscriptionItem.create({ data: { subscriptionId: s.id, organisationId: comp.organisationId, itemId: plan.id, versionId: version.id, kind: "PLAN", code: "x", name: "x" } });
    }));
    assert.equal((await checkout(comp)).body.code, "PLAN_CHANGE_UNAVAILABLE");
  });

  test("paid while an admin started another subscription: recorded, flagged, not applied", async () => {
    const t = await createTenant("PayRace");
    const { orderId } = ok(await checkout(t), "checkout");
    await runAsSystem(() => prisma.subscription.create({ data: { organisationId: t.organisationId, status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodStart: new Date() } }));
    pay(orderId);
    await webhook(success(orderId));
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.equal(order.status, "PAID", "the money is recorded");
    assert.equal(order.appliedAt, null);
    assert.match(order.problem ?? "", /not applied automatically/);
    assert.deepEqual((await subscriptions(t)).map((s) => s.source), ["COMPLIMENTARY"]);
  });
});
