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
import { queueRenewalReminders, switchDueRenewals } from "../src/modules/billing/orders.js";
import { financialYear, gstinValid, SELLER_KEY } from "../src/modules/billing/invoices.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { hashPassword } from "../src/modules/core/password.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { EmailJobs } from "../src/modules/jobs/email-jobs.js";
import { CashfreeError, rupeesToPaise, useCashfreeClient, type CashfreeClient, type CashfreeOrder, type CreateOrderInput, type CreateRefundInput } from "../src/modules/core/cashfree.js";
import { reconcilePendingRefunds } from "../src/modules/billing/refunds.js";
import { STOREFRONT_KEY } from "../src/modules/core/storefront.js";
import { subscriptionTerms } from "../src/modules/core/subscription-terms.js";
import { cleanupTenants, createMember, createTenant, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const SECRET = "cf-test-secret-for-signing";
const ADMIN_DOMAIN = "zyva-admin.test";
const ADMIN_PASSWORD = "Platform-test-password-1";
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
type RemoteRefund = { orderId: string; refundId: string; amountPaise: number; status: string };
const remoteRefunds = new Map<string, RemoteRefund>();
const refundCalls: CreateRefundInput[] = [];
/** How the simulated Cashfree answers the next refund: its status, or a refusal (400) or an outage (500). */
let refundAnswer: "PENDING" | "SUCCESS" | "REFUSE" | "DOWN" = "PENDING";
const refundView = (r: RemoteRefund) => ({ cfRefundId: `cfr_${r.refundId}`, refundId: r.refundId, orderId: r.orderId, amountPaise: r.amountPaise, status: r.status, description: r.status === "SUCCESS" ? "Refund processed" : null });
const fake: CashfreeClient = {
  async createRefund(_mode, input) {
    refundCalls.push(input);
    if (refundAnswer === "REFUSE") throw new CashfreeError("refund amount is more than the amount paid", 400, "refund_invalid");
    if (refundAnswer === "DOWN") throw new CashfreeError("Cashfree down", 502, null);
    const r = { orderId: input.orderId, refundId: input.refundId, amountPaise: rupeesToPaise(input.amountRupees), status: refundAnswer };
    remoteRefunds.set(input.refundId, r);
    return refundView(r);
  },
  async getRefund(_mode, _orderId, refundId) {
    const r = remoteRefunds.get(refundId);
    if (!r) throw new CashfreeError("refund not found", 404, "refund_not_found");
    return refundView(r);
  },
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
let savedSeller: { value: unknown } | null;
let savedSequence: { financialYear: string; prefix: string; lastNumber: number } | null;
const SELLER = { legalName: "Zyva Test Technologies Pvt Ltd", gstin: "29AAACZ1234C1ZN", addressLine1: "2 MG Road", city: "Bengaluru", stateCode: "29", postalCode: "560001", sac: "998314", invoicePrefix: "ZT" };
const setSeller = (value: unknown | null) => runAsSystem(async () => {
  await prisma.platformSetting.deleteMany({ where: { key: SELLER_KEY } });
  if (value) await prisma.platformSetting.create({ data: { key: SELLER_KEY, value: value as object } });
});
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
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = ADMIN_DOMAIN;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  process.env.CASHFREE_TEST_APP_ID = "cf-test-app";
  process.env.CASHFREE_TEST_SECRET_KEY = SECRET;
  delete process.env.CASHFREE_LIVE_APP_ID;
  delete process.env.CASHFREE_LIVE_SECRET_KEY;
  useCashfreeClient(fake);
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  saved = await runAsSystem(() => prisma.platformSetting.findUnique({ where: { key: STOREFRONT_KEY }, select: { value: true } }));
  // Platform-wide: the seller's details and this year's invoice counter are put back afterwards.
  savedSeller = await runAsSystem(() => prisma.platformSetting.findUnique({ where: { key: SELLER_KEY }, select: { value: true } }));
  savedSequence = await runAsSystem(() => prisma.invoiceSequence.findUnique({ where: { financialYear: financialYear(new Date()) } }));
  await setSeller(SELLER);
  plan = await sellable("PLAN", 99_900, ["campaigns"]);
  other = await sellable("PLAN", 299_900);
  module = await sellable("MODULE", 49_900, ["campaigns"]);
  addon = await sellable("ADDON", 10_000);
  hidden = await sellable("PLAN", 100);
});
beforeEach(async () => { failCreate = false; refundAnswer = "PENDING"; await setPage(page()); await setSeller(SELLER); });

after(async () => {
  await app?.close();
  useCashfreeClient(null);
  await runAsSystem(async () => {
    await prisma.platformSetting.deleteMany({ where: { key: STOREFRONT_KEY } });
    if (saved) await prisma.platformSetting.create({ data: { key: STOREFRONT_KEY, value: saved.value as object } });
  });
  await cleanupTenants();
  await setSeller(savedSeller?.value ?? null);
  await runAsSystem(async () => {
    const year = financialYear(new Date());
    await prisma.invoiceSequence.deleteMany({ where: { financialYear: year } });
    if (savedSequence) await prisma.invoiceSequence.create({ data: { financialYear: year, prefix: savedSequence.prefix, lastNumber: savedSequence.lastNumber } });
  });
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

  test("a complimentary subscription is not changed online", async () => {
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

// ---------- 5e-2: upgrades, changes at renewal, reminders, payments recorded by admins ----------

type AdminWho = { cookie: string; userId: string };
async function adminWith(options: { superAdmin?: boolean; permissions?: string[]; organisationIds?: string[] }): Promise<AdminWho> {
  const address = `rls-test+${randomUUID()}@${ADMIN_DOMAIN}`;
  const secret = newTotpSecret();
  const user = await runAsSystem(async () => prisma.user.create({ data: {
    email: address, emailNormalized: address, fullName: "Payments Admin", passwordHash: await hashPassword(ADMIN_PASSWORD), emailVerifiedAt: new Date(),
    mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaEnabledAt: new Date(),
  } }));
  trackUser(user.id);
  let roleId: string | null = null;
  if (options.permissions) {
    const role = await runAsSystem(() => prisma.platformRole.create({ data: { name: `Payments test ${randomUUID().slice(0, 8)}`, permissions: options.permissions! } }));
    trackPlatformRole(role.id);
    roleId = role.id;
  }
  await runAsSystem(() => prisma.platformAdmin.create({ data: {
    userId: user.id, superAdmin: options.superAdmin ?? false, roleId,
    ...(options.organisationIds ? { scopes: { create: options.organisationIds.map((organisationId) => ({ organisationId })) } } : {}),
  } }));
  const ip = freshIp();
  const login = await fetch(`${baseUrl}/platform/auth/login`, { method: "POST", headers: { "content-type": "application/json", [IP_HEADER]: ip }, body: JSON.stringify({ email: address, password: ADMIN_PASSWORD }) });
  const { mfaToken } = await login.json() as { mfaToken: string };
  const verify = await fetch(`${baseUrl}/platform/auth/mfa/verify`, { method: "POST", headers: { "content-type": "application/json", [IP_HEADER]: ip }, body: JSON.stringify({ mfaToken, code: hotp(base32Decode(secret), currentStep()) }) });
  assert.equal(verify.status, 200);
  return { cookie: verify.headers.getSetCookie().find((c) => c.startsWith("zyva_admin_session="))!.split(";")[0]!, userId: user.id };
}

const quoteFor = (who: Tenant, body: Record<string, unknown> = {}) => call(who, "POST", `/organisations/${who.organisationId}/billing/quote`, { planItemId: plan.id, interval: "MONTHLY", ...body });
/** A tenant on the plan, paid online for this month, with `daysLeft` of a 30-day period left. */
async function paidTenant(label: string, daysLeft = 15, extras: Array<{ itemId: string; quantity: number }> = []) {
  const t = await createTenant(label);
  const { orderId } = ok(await checkout(t, { extras }), "checkout");
  pay(orderId);
  await webhook(success(orderId));
  const [s] = await subscriptions(t);
  const now = Date.now();
  await runAsSystem(() => prisma.subscription.update({ where: { id: s!.id }, data: { currentPeriodStart: new Date(now - (30 - daysLeft) * 86_400_000), currentPeriodEnd: new Date(now + daysLeft * 86_400_000) } }));
  return { t, subscriptionId: s!.id };
}
const liveItems = async (subscriptionId: string) => (await runAsSystem(() => prisma.subscriptionItem.findMany({ where: { subscriptionId, removedAt: null } }))).map((i) => `${i.itemId === plan.id ? "plan" : i.itemId === other.id ? "other" : i.itemId === addon.id ? "addon" : "?"}:${i.quantity}`).sort();

describe("changing plan online", () => {
  test("an upgrade mid-period costs the difference for the time left, and applies at once", async () => {
    const { t, subscriptionId } = await paidTenant("PayUp", 20);
    const q = ok(await quoteFor(t, { planItemId: other.id }), "quote");
    assert.equal(q.purpose, "CHANGE");
    // (2,999 - 999) a month, two thirds of the period left: about ₹1,333.33, plus 18% GST.
    assert.ok(Math.abs(q.netPaise - 133_333) <= 5, `net ${q.netPaise}`);
    assert.equal(q.gstPaise, Math.round(q.netPaise * 0.18));
    assert.ok(Math.abs(q.proration.share - 2 / 3) < 0.001);
    const { orderId } = ok(await checkout(t, { planItemId: other.id }), "checkout");
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.deepEqual([order.purpose, order.subscriptionId], ["CHANGE", subscriptionId]);
    assert.equal(created.find((c) => c.orderId === orderId)!.amountRupees, (order.totalPaise / 100).toFixed(2), "Cashfree is asked for the prorated amount");
    const before = (await subscriptions(t))[0]!;
    pay(orderId);
    await webhook(success(orderId));
    assert.deepEqual(await liveItems(subscriptionId), ["other:1"]);
    const after = (await subscriptions(t))[0]!;
    assert.equal(after.currentPeriodEnd!.getTime(), before.currentPeriodEnd!.getTime(), "the period does not move");
    assert.equal(await runAsSystem(() => prisma.subscriptionChange.count({ where: { subscriptionId, action: "changed" } })), 1);
  });

  test("adding an extra mid-period is an upgrade too", async () => {
    const { t, subscriptionId } = await paidTenant("PayAddExtra", 18);
    const q = ok(await quoteFor(t, { extras: [{ itemId: addon.id, quantity: 2 }] }), "quote");
    assert.equal(q.purpose, "CHANGE");
    assert.ok(Math.abs(q.netPaise - 12_000) <= 5, `60% of 2 × ₹100: ${q.netPaise}`);
    const { orderId } = ok(await checkout(t, { extras: [{ itemId: addon.id, quantity: 2 }] }), "checkout");
    pay(orderId);
    await webhook(success(orderId));
    assert.deepEqual(await liveItems(subscriptionId), ["addon:2", "plan:1"]);
  });

  test("smaller plans, fewer extras or another billing period wait for renewal", async () => {
    const { t } = await paidTenant("PayDown2", 20, [{ itemId: addon.id, quantity: 1 }]);
    assert.equal((await quoteFor(t)).body.code, "CHANGE_AT_RENEWAL", "dropping the extra");
    assert.equal((await quoteFor(t, { extras: [{ itemId: addon.id, quantity: 1 }], interval: "ANNUAL" })).status, 400, "no yearly price for these items");
    const { t: t2 } = await paidTenant("PayDown3", 20);
    await setPage(page({ items: [plan, other, module, addon, hidden].map((i) => ({ itemId: i.id, recommended: false, badge: "", highlights: [] })) }));
    assert.equal((await quoteFor(t2, { planItemId: hidden.id })).body.code, "CHANGE_AT_RENEWAL", "a cheaper plan");
  });

  test("an upgrade paid after the subscription changed is recorded and flagged, not applied", async () => {
    const { t, subscriptionId } = await paidTenant("PayStale", 20);
    const { orderId } = ok(await checkout(t, { planItemId: other.id }), "checkout");
    await runAsSystem(() => prisma.subscription.update({ where: { id: subscriptionId }, data: { currentPeriodEnd: new Date(Date.now() + 40 * 86_400_000) } }));
    pay(orderId);
    await webhook(success(orderId));
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.equal(order.status, "PAID");
    assert.equal(order.appliedAt, null);
    assert.match(order.problem ?? "", /changed after this upgrade was priced/);
    assert.deepEqual(await liveItems(subscriptionId), ["plan:1"]);
  });
});

describe("renewing with other items", () => {
  test("the new items start with the new period; until then everything stays as it is", async () => {
    const { t, subscriptionId } = await paidTenant("PayRenewSwitch", 10);
    const end = (await subscriptions(t))[0]!.currentPeriodEnd!;
    const q = ok(await quoteFor(t, { planItemId: other.id }), "quote");
    assert.equal(q.purpose, "RENEWAL");
    assert.equal(q.totalPaise, 353_882, "a full period of the new plan");
    assert.equal(new Date(q.startsAt).getTime(), end.getTime());
    const { orderId } = ok(await checkout(t, { planItemId: other.id }), "checkout");
    pay(orderId);
    await webhook(success(orderId));

    assert.deepEqual(await liveItems(subscriptionId), ["plan:1"], "still the plan paid for");
    const overview = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing`), "overview");
    assert.equal(new Date(overview.subscription.nextPeriod.from).getTime(), end.getTime());
    assert.deepEqual(overview.subscription.nextPeriod.items.map((i: any) => i.kind), ["PLAN"]);
    assert.equal(overview.subscription.id, undefined, "no internal ids");
    assert.equal((await quoteFor(t)).body.code, "ALREADY_RENEWED");

    assert.equal(await switchDueRenewals(new Date(end.getTime() - 60_000), 100, [t.organisationId]), 0, "not before the new period");
    assert.equal(await switchDueRenewals(new Date(end.getTime() + 60_000), 100, [t.organisationId]), 1);
    assert.equal(await switchDueRenewals(new Date(end.getTime() + 120_000), 100, [t.organisationId]), 0, "once");
    assert.deepEqual(await liveItems(subscriptionId), ["other:1"]);
    assert.equal(ok(await call(t, "GET", `/organisations/${t.organisationId}/billing`), "after").subscription.nextPeriod, null);
  });

  test("past due: a renewal with other items switches them straight away", async () => {
    const { t, subscriptionId } = await paidTenant("PayLateSwitch", 10);
    await runAsSystem(() => prisma.subscription.update({ where: { id: subscriptionId }, data: { status: "PAST_DUE", currentPeriodEnd: new Date(Date.now() - 86_400_000) } }));
    const { orderId } = ok(await checkout(t, { planItemId: other.id }), "checkout");
    pay(orderId);
    await webhook(success(orderId));
    assert.deepEqual(await liveItems(subscriptionId), ["other:1"]);
    assert.equal((await subscriptions(t))[0]!.status, "ACTIVE");
  });
});

describe("renewal reminders", () => {
  test("queued once per stage for paid subscriptions, and sent only while they still apply", async () => {
    const saved = process.env.EMAIL_FROM;
    process.env.EMAIL_FROM = "billing@zyva.test";
    try {
      const { t, subscriptionId } = await paidTenant("PayRemind", 3);
      const member = await createMember(t, "SUPPORT_EXECUTIVE");
      void member;
      const jobs = () => runAsSystem(() => prisma.outboxJob.findMany({ where: { organisationId: t.organisationId, type: "email.billing_reminder" } }));
      assert.equal(await queueRenewalReminders(new Date(), [t.organisationId]), 1);
      assert.equal(await queueRenewalReminders(new Date(), [t.organisationId]), 0, "the same reminder is not queued twice");
      assert.deepEqual((await jobs()).map((j) => (j.payload as any).stage), ["week"]);
      const end = (await subscriptions(t))[0]!.currentPeriodEnd!;
      assert.equal(await queueRenewalReminders(new Date(end.getTime() - 3_600_000), [t.organisationId]), 1, "the day before");

      const sent: Array<{ to: string[]; stage: string }> = [];
      const emails = new EmailJobs({ client: prisma } as any, { sendBillingReminder: async (to: string[], d: { stage: string }) => { sent.push({ to, stage: d.stage }); } } as any);
      const week = (await jobs()).find((j) => (j.payload as any).stage === "week")!;
      await emails.billingReminder(week.payload as any);
      const owner = await runAsSystem(() => prisma.user.findUniqueOrThrow({ where: { id: t.userId } }));
      assert.deepEqual(sent, [{ to: [owner.email], stage: "week" }], "only people who manage billing");

      // Renewed meanwhile: the period end moved, so the old reminder is not sent.
      await runAsSystem(() => prisma.subscription.update({ where: { id: subscriptionId }, data: { currentPeriodEnd: new Date(end.getTime() + 30 * 86_400_000) } }));
      await emails.billingReminder(week.payload as any);
      assert.equal(sent.length, 1);
    } finally {
      if (saved === undefined) delete process.env.EMAIL_FROM; else process.env.EMAIL_FROM = saved;
    }
  });

  test("none without email set up, for trials, or for plans set to end", async () => {
    const saved = process.env.EMAIL_FROM;
    delete process.env.EMAIL_FROM;
    try {
      const { t } = await paidTenant("PayNoEmail", 3);
      assert.equal(await queueRenewalReminders(new Date(), [t.organisationId]), 0);
      process.env.EMAIL_FROM = "billing@zyva.test";
      const trial = await createTenant("PayTrialRemind");
      await trialFor(trial);
      await runAsSystem(() => prisma.subscription.updateMany({ where: { organisationId: trial.organisationId }, data: { currentPeriodEnd: new Date(Date.now() + 2 * 86_400_000) } }));
      const { t: ending, subscriptionId } = await paidTenant("PayEnding", 3);
      await runAsSystem(() => prisma.subscription.update({ where: { id: subscriptionId }, data: { cancelAtPeriodEnd: true } }));
      assert.equal(await queueRenewalReminders(new Date(), [trial.organisationId, ending.organisationId]), 0);
    } finally {
      if (saved === undefined) delete process.env.EMAIL_FROM; else process.env.EMAIL_FROM = saved;
    }
  });
});

describe("payments recorded by admins", () => {
  const record = (who: AdminWho, t: Tenant, body: Record<string, unknown> = {}) => call(who, "POST", `/platform/tenants/${t.organisationId}/subscription/payments`, {
    planItemId: plan.id, interval: "MONTHLY", amountPaise: 117_882, reference: `UTR-${randomUUID().slice(0, 8)}`, receivedOn: new Date().toISOString(), reason: "Bank transfer received", ...body,
  });

  test("a bank transfer starts a paid plan, replacing the trial; the amount must match and a reference counts once", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.record"] });
    const t = await createTenant("PayManual");
    await trialFor(t);
    const wrong = await record(admin, t, { amountPaise: 99_900 });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, "AMOUNT_MISMATCH");
    assert.equal(wrong.body.expectedPaise, 117_882);

    const view = ok(await record(admin, t, { reference: "UTR-12345" }), "record");
    assert.deepEqual((await subscriptions(t)).map((s) => [s.source, s.status]), [["TRIAL", "CANCELLED"], ["MANUAL", "ACTIVE"]]);
    assert.equal(view.payments[0].method, "MANUAL");
    assert.equal(view.payments[0].reference, "UTR-12345");
    assert.equal(view.payments[0].status, "PAID");
    assert.ok(view.payments[0].appliedAt);
    assert.equal(await runAsSystem(() => prisma.platformAuditLog.count({ where: { action: "platform.payment_recorded", tenantId: t.organisationId } })), 1);
    assert.equal((await record(admin, t, { reference: "utr-12345" })).status, 409, "the same reference again");
  });

  test("a second payment renews from the end of the paid period, at any time; items not on the page can be sold", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.record"] });
    const t = await createTenant("PayManualRenew");
    ok(await record(admin, t), "first");
    const first = (await subscriptions(t))[0]!;
    ok(await record(admin, t, { planItemId: hidden.id, amountPaise: 118 }), "renewal to a plan not on the page");
    const [s, ...rest] = await subscriptions(t);
    assert.equal(rest.length, 0);
    assert.equal(s!.currentPeriodStart.getTime(), first.currentPeriodEnd!.getTime());
    const pending = await runAsSystem(() => prisma.paymentOrder.findFirstOrThrow({ where: { organisationId: t.organisationId, purpose: "RENEWAL" } }));
    assert.equal(pending.switchAt!.getTime(), first.currentPeriodEnd!.getTime(), "its items switch when that period starts");
  });

  test("only admins with payments.record, within their organisations; never over a complimentary plan", async () => {
    const t = await createTenant("PayManualWho");
    const manager = await adminWith({ permissions: ["tenants.view", "tenants.manage"] });
    assert.equal((await record(manager, t)).status, 403);
    const elsewhere = await adminWith({ permissions: ["tenants.view", "payments.record"], organisationIds: [(await createTenant("PayOtherOrg")).organisationId] });
    assert.equal((await record(elsewhere, t)).status, 404);
    const admin = await adminWith({ permissions: ["tenants.view", "payments.record"] });
    await runAsSystem(() => prisma.subscription.create({ data: { organisationId: t.organisationId, status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodStart: new Date() } }));
    assert.equal((await record(admin, t)).body.code, "PLAN_CHANGE_UNAVAILABLE");
    assert.equal((await record(admin, t, { receivedOn: new Date(Date.now() - 100 * 86_400_000).toISOString() })).status, 400, "too long ago");
  });
});

// ---------- Sprint 6: GST invoices ----------

const invoicesOf = (t: Tenant) => runAsSystem(() => prisma.invoice.findMany({ where: { organisationId: t.organisationId }, orderBy: { sequence: "asc" } }));
async function paidOnline(label: string, body: Record<string, unknown> = {}) {
  const t = await createTenant(label);
  const { orderId } = ok(await checkout(t, body), "checkout");
  pay(orderId);
  await webhook(success(orderId));
  return t;
}

describe("GST invoices", () => {
  test("GSTINs are checked, and the financial year turns on 1 April in India", () => {
    assert.equal(gstinValid("27AAPFU0939F1ZV"), true, "a published example");
    assert.equal(gstinValid("27AAPFU0939F1ZW"), false, "wrong check character");
    assert.equal(gstinValid("27aapfu0939f1zv"), false);
    assert.equal(financialYear(new Date("2027-03-31T18:29:00Z")), "2026-27");
    assert.equal(financialYear(new Date("2027-03-31T18:31:00Z")), "2027-28");
  });

  test("a payment gets its invoice at once, numbered in sequence, with GST split by state", async () => {
    const a = await paidOnline("InvA", { extras: [{ itemId: addon.id, quantity: 2 }] });
    const b = await paidOnline("InvB");
    const [ia] = await invoicesOf(a);
    const [ib] = await invoicesOf(b);
    assert.ok(ia && ib);
    const year = financialYear(new Date()).slice(2);
    assert.match(ia!.number, new RegExp(`^ZT/${year}/\\d{5}$`));
    assert.equal(ib!.sequence, ia!.sequence + 1, "consecutive");
    assert.ok(ia!.number.length <= 16);
    // No billing details: place of supply is the seller's state, so CGST + SGST.
    assert.equal(ia!.taxSplit, "CGST_SGST");
    assert.equal(ia!.placeOfSupply, "29");
    assert.deepEqual([ia!.taxablePaise, ia!.cgstPaise + ia!.sgstPaise, ia!.igstPaise, ia!.totalPaise], [99_900 + 20_000, 17_982 + 3_600, 0, 141_482]);
    assert.ok(Math.abs(ia!.cgstPaise - ia!.sgstPaise) <= 1);
    assert.deepEqual((ia!.lines as any[]).map((l) => [l.description, l.quantity, l.taxablePaise, l.sac]), [["Pay plan, monthly subscription", 1, 99_900, "998314"], ["Pay addon, monthly subscription", 2, 20_000, "998314"]]);
    assert.equal((ia!.buyer as any).gstin, null);
  });

  test("with the customer's GSTIN in another state: IGST, and their details are on the invoice", async () => {
    const t = await createTenant("InvIgst");
    const profile = { legalName: "Customer Traders LLP", gstin: "27AAACZ1234C1ZR", addressLine1: "5 Linking Road", city: "Mumbai", stateCode: "27", postalCode: "400050" };
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/billing/profile`, { ...profile, gstin: "27AAACZ1234C1ZS" })).status, 400, "bad check character");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/billing/profile`, { ...profile, stateCode: "29" })).status, 400, "GSTIN of another state");
    ok(await call(t, "PUT", `/organisations/${t.organisationId}/billing/profile`, { ...profile, gstin: "27aaacz1234c1zr" }), "save (lower case is accepted)");
    const { orderId } = ok(await checkout(t), "checkout");
    pay(orderId);
    await webhook(success(orderId));
    const [invoice] = await invoicesOf(t);
    assert.equal(invoice!.taxSplit, "IGST");
    assert.equal(invoice!.placeOfSupply, "27");
    assert.deepEqual([invoice!.cgstPaise, invoice!.sgstPaise, invoice!.igstPaise], [0, 0, 17_982]);
    assert.equal((invoice!.buyer as any).gstin, "27AAACZ1234C1ZR");

    // Changing the details later does not touch an issued invoice.
    ok(await call(t, "PUT", `/organisations/${t.organisationId}/billing/profile`, { ...profile, legalName: "Renamed LLP" }), "change");
    assert.equal(((await invoicesOf(t))[0]!.buyer as any).legalName, "Customer Traders LLP");
    await assert.rejects(runAsSystem(() => prisma.invoice.update({ where: { id: invoice!.id }, data: { totalPaise: 1 } })), /append-only|cannot/i, "invoices are final");
  });

  test("customers see their own invoices only; people without billing.manage see none", async () => {
    const t = await paidOnline("InvMine");
    const list = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/invoices`), "list");
    assert.equal(list.data.length, 1);
    const invoice = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/invoices/${list.data[0].id}`), "invoice");
    assert.equal(invoice.seller.gstin, SELLER.gstin);
    assert.equal(invoice.placeOfSupplyName, "Karnataka");
    assert.equal(invoice.payment.method, "CASHFREE");
    const stranger = await createTenant("InvNosy");
    assert.equal((await call(stranger, "GET", `/organisations/${stranger.organisationId}/billing/invoices/${list.data[0].id}`)).status, 404);
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "GET", `/organisations/${t.organisationId}/billing/invoices`)).status, 403);
    assert.equal((await call(agent, "PUT", `/organisations/${t.organisationId}/billing/profile`, {})).status, 403);
  });

  test("an upgrade's invoice says what the difference was for", async () => {
    const { t } = await paidTenant("InvUpgrade", 20);
    const { orderId } = ok(await checkout(t, { planItemId: other.id }), "checkout");
    pay(orderId);
    await webhook(success(orderId));
    const invoices = await invoicesOf(t);
    const upgrade = invoices.at(-1)!;
    const order = await runAsSystem(() => prisma.paymentOrder.findUniqueOrThrow({ where: { orderId } }));
    assert.equal(upgrade.totalPaise, order.totalPaise);
    assert.match((upgrade.lines as any[])[0].description, /^Upgrade to Pay plan: difference for 67% of the period to /);
  });

  test("no seller details: no online payment and no recorded payment, because no invoice could be issued", async () => {
    await setSeller(null);
    const t = await createTenant("InvNoSeller");
    assert.equal((await checkout(t)).body.code, "PAYMENTS_OFF");
    const admin = await adminWith({ permissions: ["tenants.view", "payments.record"] });
    const r = await call(admin, "POST", `/platform/tenants/${t.organisationId}/subscription/payments`, { planItemId: plan.id, interval: "MONTHLY", amountPaise: 117_882, reference: "UTR-NOSELLER", receivedOn: new Date().toISOString(), reason: "Bank transfer received" });
    assert.equal(r.body.code, "SELLER_DETAILS_MISSING");
  });

  test("admins: a recorded payment gets an invoice; missing ones can be issued later, once", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.record"] });
    const t = await createTenant("InvManual");
    const view = ok(await call(admin, "POST", `/platform/tenants/${t.organisationId}/subscription/payments`, { planItemId: plan.id, interval: "MONTHLY", amountPaise: 117_882, reference: "UTR-INV-1", receivedOn: new Date().toISOString(), reason: "Bank transfer received" }), "record");
    assert.match(view.payments[0].invoice.number, /^ZT\//);
    const shown = ok(await call(admin, "GET", `/platform/tenants/${t.organisationId}/invoices/${view.payments[0].invoice.id}`), "admin view");
    assert.equal(shown.payment.reference, "UTR-INV-1");

    // A paid, applied order without an invoice (as when it was paid before the seller was set up).
    const lonely = await runAsSystem(() => prisma.paymentOrder.create({ data: { organisationId: t.organisationId, orderId: `zm_${randomUUID().replace(/-/g, "").slice(0, 20)}`, purpose: "NEW", method: "MANUAL", status: "PAID", paidAt: new Date(), appliedAt: new Date(), interval: "MONTHLY", lines: [], netPaise: 10_000, gstPaise: 1_800, totalPaise: 11_800, gstRateBasisPoints: 1800, reference: "UTR-INV-OLD" } }));
    const viewer = await adminWith({ permissions: ["tenants.view"] });
    assert.equal((await call(viewer, "POST", `/platform/tenants/${t.organisationId}/invoices/issue`)).status, 403);
    const issued = ok(await call(admin, "POST", `/platform/tenants/${t.organisationId}/invoices/issue`), "issue");
    assert.equal(issued.issued.length, 1);
    assert.deepEqual(ok(await call(admin, "POST", `/platform/tenants/${t.organisationId}/invoices/issue`), "again").issued, [], "once");
    assert.ok(await runAsSystem(() => prisma.invoice.findUnique({ where: { paymentOrderId: lonely.id } })));
  });

  test("the seller's details: settings.manage only, validated, audited, and no overwriting each other", async () => {
    const viewer = await adminWith({ permissions: ["tenants.view"] });
    assert.equal((await call(viewer, "GET", "/platform/billing/seller")).status, 403);
    const admin = await adminWith({ permissions: ["settings.manage"] });
    const current = ok(await call(admin, "GET", "/platform/billing/seller"), "get");
    assert.equal(current.complete, true);
    assert.equal(current.states["29"], "Karnataka");
    const put = (seller: unknown, basedOn = current.updatedAt) => call(admin, "PUT", "/platform/billing/seller", { seller, basedOn });
    assert.equal((await put({ ...SELLER, gstin: "29AAACZ1234C1ZM" })).status, 400, "bad GSTIN");
    assert.equal((await put({ ...SELLER, stateCode: "27" })).status, 400, "GSTIN from another state");
    assert.equal((await put({ ...SELLER, sac: "12345" })).status, 400, "SAC");
    assert.equal((await put({ ...SELLER, invoicePrefix: "TOOLONG" })).status, 400, "prefix");
    const saved = ok(await put({ ...SELLER, legalName: "Zyva Test Renamed Pvt Ltd" }), "save");
    assert.equal(saved.seller.legalName, "Zyva Test Renamed Pvt Ltd");
    assert.equal((await put(SELLER)).status, 409, "based on an older version");
    assert.equal(await runAsSystem(() => prisma.platformAuditLog.count({ where: { action: "platform.invoice_seller_updated", actorUserId: admin.userId } })), 1);
  });
});

// ---------- Sprint 7: refunds and credit notes ----------

const paidOrder = (t: Tenant) => runAsSystem(() => prisma.paymentOrder.findFirstOrThrow({ where: { organisationId: t.organisationId, status: "PAID" }, orderBy: { createdAt: "desc" } }));
const refundsOf = (t: Tenant) => runAsSystem(() => prisma.refund.findMany({ where: { organisationId: t.organisationId }, orderBy: { createdAt: "asc" } }));
const notesOf = (t: Tenant) => runAsSystem(() => prisma.creditNote.findMany({ where: { organisationId: t.organisationId }, orderBy: { sequence: "asc" } }));
const refundWebhook = (orderId: string, refundId: string, status = "SUCCESS") => ({ type: "REFUND_STATUS_WEBHOOK", event_time: new Date().toISOString(), data: { refund: { order_id: orderId, refund_id: refundId, refund_status: status, refund_amount: 1 } } });
const refund = (who: AdminWho, t: Tenant, orderId: string, body: Record<string, unknown>) => call(who, "POST", `/platform/tenants/${t.organisationId}/payments/${orderId}/refunds`, { reason: "Customer asked to cancel", endSubscription: false, ...body });

describe("refunds and credit notes", () => {
  test("a partial online refund is sent to Cashfree, and completes with a credit note when Cashfree confirms it", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.refund"] });
    const { t, subscriptionId } = await paidTenant("RefPart", 20);
    const order = await paidOrder(t);
    const r = ok(await refund(admin, t, order.orderId, { amountPaise: 50_000 }), "refund");
    assert.equal(r.outcome, "pending");
    const sent = refundCalls.at(-1)!;
    assert.equal(sent.orderId, order.orderId);
    assert.equal(sent.amountRupees, "500.00");
    const [row] = await refundsOf(t);
    assert.equal(row!.status, "PENDING");
    assert.equal(sent.refundId, row!.refundId);
    assert.equal(sent.idempotencyKey, row!.id);
    assert.deepEqual([row!.netPaise + row!.gstPaise, row!.gstPaise], [50_000, Math.round(50_000 * 17_982 / 117_882)]);
    assert.equal((await notesOf(t)).length, 0, "no credit note before the money is returned");
    assert.equal(r.view.payments[0].refundablePaise, 117_882 - 50_000);

    // Cashfree processes it; the webhook only prompts a read-back.
    remoteRefunds.get(row!.refundId)!.status = "SUCCESS";
    assert.equal((await webhook(refundWebhook(order.orderId, row!.refundId))).status, 200);
    const [done] = await refundsOf(t);
    assert.equal(done!.status, "SUCCEEDED");
    assert.equal(done!.cfRefundId, `cfr_${row!.refundId}`);
    const [note] = await notesOf(t);
    const invoice = await runAsSystem(() => prisma.invoice.findUniqueOrThrow({ where: { paymentOrderId: order.id } }));
    assert.match(note!.number, new RegExp(`^ZTCN/${financialYear(new Date()).slice(2)}/\\d{5}$`));
    assert.equal(note!.invoiceId, invoice.id);
    assert.equal(note!.taxSplit, invoice.taxSplit);
    assert.deepEqual([note!.taxablePaise, note!.cgstPaise + note!.sgstPaise, note!.totalPaise], [done!.netPaise, done!.gstPaise, 50_000]);
    assert.match((note!.lines as any[])[0].description, new RegExp(`^Partial refund of invoice ${invoice.number.replace(/\//g, "\\/")}$`));
    assert.equal((await runAsSystem(() => prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } }))).status, "ACTIVE", "kept, as chosen");

    // A webhook again changes nothing.
    await webhook(refundWebhook(order.orderId, row!.refundId));
    assert.equal((await notesOf(t)).length, 1);

    // The customer sees it among their invoices, and can open it; another organisation cannot.
    const list = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/invoices`), "list");
    const listed = list.data.find((d: any) => d.kind === "credit_note");
    assert.equal(listed.against, invoice.number);
    const shown = ok(await call(t, "GET", `/organisations/${t.organisationId}/billing/credit-notes/${listed.id}`), "credit note");
    assert.equal(shown.against.number, invoice.number);
    assert.equal(shown.reason, "Customer asked to cancel");
    const stranger = await createTenant("RefNosy");
    assert.equal((await call(stranger, "GET", `/organisations/${stranger.organisationId}/billing/credit-notes/${listed.id}`)).status, 404);
    await assert.rejects(runAsSystem(() => prisma.creditNote.update({ where: { id: note!.id }, data: { totalPaise: 1 } })), /append-only|cannot/i, "credit notes are final");
  });

  test("never more than was paid; a refused refund does not count", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.refund"] });
    const { t } = await paidTenant("RefLimit", 20);
    const order = await paidOrder(t);
    const tooMuch = await refund(admin, t, order.orderId, { amountPaise: 117_883 });
    assert.equal(tooMuch.status, 400);
    assert.equal(tooMuch.body.code, "REFUND_TOO_LARGE");
    refundAnswer = "REFUSE";
    const refused = ok(await refund(admin, t, order.orderId, { amountPaise: 100_000 }), "refused by Cashfree");
    assert.equal(refused.outcome, "refused");
    assert.equal((await refundsOf(t))[0]!.status, "FAILED");
    refundAnswer = "SUCCESS";
    const full = ok(await refund(admin, t, order.orderId, { amountPaise: 117_882 }), "the whole amount is still refundable");
    assert.equal(full.outcome, "succeeded");
    assert.equal(full.view.payments[0].refundablePaise, 0);
    assert.equal((await refund(admin, t, order.orderId, { amountPaise: 100 })).body.code, "REFUND_TOO_LARGE");
    // The database refuses it too, whatever the application does.
    await assert.rejects(runAsSystem(() => prisma.refund.create({ data: { organisationId: t.organisationId, paymentOrderId: order.id, refundId: `zr_direct_${TAG}`, method: "CASHFREE", mode: "TEST", amountPaise: 100, netPaise: 85, gstPaise: 15, reason: "Direct insert", endSubscription: false, requestedByUserId: admin.userId } })), /more than the payment/);
    const [first] = await refundsOf(t);
    await assert.rejects(runAsSystem(() => prisma.refund.update({ where: { id: first!.id }, data: { amountPaise: 200, netPaise: 170, gstPaise: 30 } })), /never changes/);
    await assert.rejects(runAsSystem(() => prisma.refund.update({ where: { id: first!.id }, data: { status: "PENDING" } })), /is final/);
  });

  test("a full refund can end the subscription paid for, when the money is returned", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.refund"] });
    const { t, subscriptionId } = await paidTenant("RefEnd", 20);
    const order = await paidOrder(t);
    refundAnswer = "SUCCESS";
    ok(await refund(admin, t, order.orderId, { amountPaise: 117_882, endSubscription: true, reason: "Cancelled within the first week" }), "refund");
    const sub = await runAsSystem(() => prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } }));
    assert.equal(sub.status, "CANCELLED");
    assert.ok(sub.endedAt);
    const change = await runAsSystem(() => prisma.subscriptionChange.findFirst({ where: { subscriptionId, action: "refunded" } }));
    assert.equal(change!.reason, "Cancelled within the first week");
    assert.equal(change!.actorUserId, admin.userId);
    assert.match(((await notesOf(t))[0]!.lines as any[])[0].description, /^Full refund of invoice /);
    assert.equal(await runAsSystem(() => prisma.platformAuditLog.count({ where: { action: "platform.payment_refunded", actorUserId: admin.userId } })), 1);
  });

  test("a pending refund ends the subscription only when it succeeds; the sweep reads pending ones back", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.refund"] });
    const { t, subscriptionId } = await paidTenant("RefSweep", 20);
    const order = await paidOrder(t);
    refundAnswer = "DOWN";
    const r = ok(await refund(admin, t, order.orderId, { amountPaise: 117_882, endSubscription: true }), "refund while Cashfree is down");
    assert.equal(r.outcome, "pending");
    const [row] = await refundsOf(t);
    assert.equal((await runAsSystem(() => prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } }))).status, "ACTIVE");
    // Cashfree never got it: after ten minutes the sweep sends it again (same idempotency key).
    await runAsSystem(() => prisma.$executeRaw`ALTER TABLE "Refund" DISABLE TRIGGER zyva_refund_rules`.then(() => prisma.$executeRaw`UPDATE "Refund" SET "createdAt" = ${new Date(Date.now() - 11 * 60_000)} WHERE "id" = ${row!.id}::uuid`).finally(() => prisma.$executeRaw`ALTER TABLE "Refund" ENABLE TRIGGER zyva_refund_rules`));
    refundAnswer = "PENDING";
    await reconcilePendingRefunds();
    assert.equal(refundCalls.at(-1)!.idempotencyKey, row!.id);
    assert.equal((await refundsOf(t))[0]!.status, "PENDING");
    // Cashfree cancels it: failed, the subscription untouched, no credit note.
    remoteRefunds.get(row!.refundId)!.status = "CANCELLED";
    const checked = ok(await call(admin, "POST", `/platform/tenants/${t.organisationId}/refunds/${row!.id}/check`), "check now");
    assert.equal(checked.outcome, "failed");
    assert.equal((await runAsSystem(() => prisma.subscription.findUniqueOrThrow({ where: { id: subscriptionId } }))).status, "ACTIVE");
    assert.equal((await notesOf(t)).length, 0);
  });

  test("a recorded payment is refunded as paid back by bank, at once", async () => {
    const admin = await adminWith({ permissions: ["tenants.view", "payments.record", "payments.refund"] });
    const t = await createTenant("RefManual");
    ok(await call(admin, "POST", `/platform/tenants/${t.organisationId}/subscription/payments`, { planItemId: plan.id, interval: "MONTHLY", amountPaise: 117_882, reference: "UTR-REF-IN", receivedOn: new Date().toISOString(), reason: "Bank transfer received" }), "record");
    const order = await paidOrder(t);
    assert.match(String((await refund(admin, t, order.orderId, { amountPaise: 20_000 })).text), /bank reference/, "a reference is needed");
    const done = ok(await refund(admin, t, order.orderId, { amountPaise: 20_000, reference: "UTR-REF-OUT" }), "refund");
    assert.equal(done.outcome, "succeeded");
    const [row] = await refundsOf(t);
    assert.deepEqual([row!.status, row!.method, row!.reference], ["SUCCEEDED", "MANUAL", "UTR-REF-OUT"]);
    assert.equal((await notesOf(t)).length, 1);
    const payment = done.view.payments.find((p: any) => p.orderId === order.orderId);
    assert.equal(payment.refunds[0].creditNote.number, (await notesOf(t))[0]!.number);
    const note = ok(await call(admin, "GET", `/platform/tenants/${t.organisationId}/credit-notes/${payment.refunds[0].creditNote.id}`), "admin view");
    assert.equal(note.refund.reference, "UTR-REF-OUT");
  });

  test("who can refund: payments.refund in scope; not unpaid orders; not tenants", async () => {
    const { t } = await paidTenant("RefWho", 20);
    const order = await paidOrder(t);
    const recorder = await adminWith({ permissions: ["tenants.view", "payments.record"] });
    assert.equal((await refund(recorder, t, order.orderId, { amountPaise: 100 })).status, 403);
    const elsewhere = await createTenant("RefElse");
    const scoped = await adminWith({ permissions: ["tenants.view", "payments.refund"], organisationIds: [elsewhere.organisationId] });
    assert.equal((await refund(scoped, t, order.orderId, { amountPaise: 100 })).status, 404);
    const admin = await adminWith({ permissions: ["tenants.view", "payments.refund"] });
    assert.equal((await refund(admin, elsewhere, order.orderId, { amountPaise: 100 })).status, 404, "an order of another organisation");
    const open = ok(await checkout(elsewhere), "an unpaid order");
    assert.equal((await refund(admin, elsewhere, open.orderId, { amountPaise: 100 })).body.code, "NOT_REFUNDABLE");
    assert.ok([401, 403].includes((await call(t, "POST", `/platform/tenants/${t.organisationId}/payments/${order.orderId}/refunds`, { amountPaise: 100, reason: "Self refund", endSubscription: false })).status), "a customer cannot refund");
    assert.equal((await refund(admin, t, order.orderId, { amountPaise: 99 })).status, 400, "at least a rupee");
    assert.equal((await refunds(t)).length, 0);
  });
});
const refunds = refundsOf;
