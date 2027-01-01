// The customer subscription page (Sprint 5d): what platform admins set up, the totals the server
// works out (GST included), and what an organisation sees on Plan & billing.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { hashPassword } from "../src/modules/core/password.js";
import { quote, STOREFRONT_KEY } from "../src/modules/core/storefront.js";
import { SELLER_KEY } from "../src/modules/billing/invoices.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { cleanupTenants, createMember, createTenant, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
const IP_HEADER = "x-test-client-ip";
const TAG = `f${randomUUID().slice(0, 6)}`;

let app: INestApplication;
let baseUrl: string;
let lastOctet = 0;
const freshIp = () => `10.72.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
type Who = { cookie: string; ip: string; userId: string };
type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string; ip?: string }, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers: { cookie: who.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}), [IP_HEADER]: who.ip ?? "10.72.250.1" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}
function ok(result: Result, what: string) {
  assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
  return result.body;
}
const status = async (promise: Promise<Result>) => (await promise).status;

async function adminWith(options: { superAdmin?: boolean; permissions?: string[]; organisationIds?: string[] }): Promise<Who> {
  const address = `rls-test+${randomUUID()}@${DOMAIN}`;
  const secret = newTotpSecret();
  const user = await runAsSystem(async () => prisma.user.create({ data: {
    email: address, emailNormalized: address, fullName: "Subscription Admin", passwordHash: await hashPassword(PASSWORD), emailVerifiedAt: new Date(),
    mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaEnabledAt: new Date(),
  } }));
  trackUser(user.id);
  let roleId: string | null = null;
  if (options.permissions) {
    const role = await runAsSystem(() => prisma.platformRole.create({ data: { name: `Subscription test ${randomUUID().slice(0, 8)}`, permissions: options.permissions! } }));
    trackPlatformRole(role.id);
    roleId = role.id;
  }
  await runAsSystem(() => prisma.platformAdmin.create({ data: {
    userId: user.id, superAdmin: options.superAdmin ?? false, roleId,
    ...(options.organisationIds ? { scopes: { create: options.organisationIds.map((organisationId) => ({ organisationId })) } } : {}),
  } }));
  const ip = freshIp();
  const login = await fetch(`${baseUrl}/platform/auth/login`, { method: "POST", headers: { "content-type": "application/json", [IP_HEADER]: ip }, body: JSON.stringify({ email: address, password: PASSWORD }) });
  const { mfaToken } = await login.json() as { mfaToken: string };
  const verify = await fetch(`${baseUrl}/platform/auth/mfa/verify`, { method: "POST", headers: { "content-type": "application/json", [IP_HEADER]: ip }, body: JSON.stringify({ mfaToken, code: hotp(base32Decode(secret), currentStep()) }) });
  assert.equal(verify.status, 200);
  return { cookie: verify.headers.getSetCookie().find((c) => c.startsWith("zyva_admin_session="))!.split(";")[0]!, ip, userId: user.id };
}

type Kind = "PLAN" | "MODULE" | "ADDON";
async function sellable(kind: Kind, options: { placeholder?: boolean; monthly?: number; annual?: number; taxInclusive?: boolean } = {}) {
  const prices = [
    ...(options.monthly ? [{ interval: "MONTHLY" as const, amountPaise: options.monthly }] : []),
    ...(options.annual ? [{ interval: "ANNUAL" as const, amountPaise: options.annual }] : []),
  ].map((p) => ({ ...p, taxInclusive: options.taxInclusive ?? false, effectiveFrom: new Date(Date.now() - 1000) }));
  return runAsSystem(() => prisma.catalogueItem.create({ data: {
    kind, code: `${TAG}-${randomUUID().slice(0, 6)}`, name: `Shop ${kind.toLowerCase()}`, status: "ACTIVE", placeholder: options.placeholder ?? false,
    versions: { create: { version: 1, status: "PUBLISHED", publishedAt: new Date(), contents: { moduleKeys: [], featureKeys: [], limits: {} } } },
    prices: { create: prices },
  } }));
}

let superAdmin: Who;
let saved: { value: unknown } | null;
let plan: { id: string };
let other: { id: string };
let addon: { id: string };
let placeholder: { id: string };
let owner: Tenant;

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  for (const k of ["CASHFREE_TEST_APP_ID", "CASHFREE_TEST_SECRET_KEY", "CASHFREE_LIVE_APP_ID", "CASHFREE_LIVE_SECRET_KEY"]) delete process.env[k];
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  superAdmin = await adminWith({ superAdmin: true });
  // A platform-wide setting: keep it and put it back afterwards.
  saved = await runAsSystem(() => prisma.platformSetting.findUnique({ where: { key: STOREFRONT_KEY }, select: { value: true } }));
  await runAsSystem(() => prisma.platformSetting.deleteMany({ where: { key: STOREFRONT_KEY } }));
  plan = await sellable("PLAN", { monthly: 99_900, annual: 999_000 });
  other = await sellable("PLAN", { monthly: 299_900 });
  addon = await sellable("ADDON", { monthly: 49_900, taxInclusive: true });
  placeholder = await sellable("PLAN", { monthly: 100, placeholder: true });
  owner = await createTenant("Shop");
});

after(async () => {
  await app?.close();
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
  delete process.env.CLIENT_IP_HEADER;
  await prisma.$disconnect();
});

const base = (over: Record<string, unknown> = {}) => ({
  enabled: true, headline: "Plans for growing teams", description: "Pick what fits.", termsNote: "Prices in rupees.", intervals: "BOTH", annualSavingsLabel: "2 months free",
  checkout: "CONTACT_SALES", contactEmail: "sales@zyva.test", gstRateBasisPoints: 1800, payments: { enabled: false, mode: "TEST" },
  items: [{ itemId: plan.id, recommended: true, badge: "Popular", highlights: ["Everything to start"] }, { itemId: other.id, recommended: false, badge: "", highlights: [] }, { itemId: addon.id, recommended: false, badge: "", highlights: [] }],
  ...over,
});
const save = async (config: unknown, who: Who = superAdmin) => {
  const current = ok(await call(superAdmin, "GET", "/platform/storefront"), "current");
  return call(who, "PUT", "/platform/storefront", { config, basedOn: current.updatedAt });
};

describe("totals are worked out on the server", () => {
  test("GST is added to prices without it and taken out of prices that include it, in whole paise", () => {
    assert.deepEqual(quote({ id: "p", interval: "MONTHLY", amountPaise: 99_900, taxInclusive: false }, 1800), { interval: "MONTHLY", priceId: "p", amountPaise: 99_900, taxInclusive: false, gstRateBasisPoints: 1800, netPaise: 99_900, gstPaise: 17_982, totalPaise: 117_882 });
    const inclusive = quote({ id: "p", interval: "MONTHLY", amountPaise: 117_882, taxInclusive: true }, 1800);
    assert.deepEqual([inclusive.netPaise, inclusive.gstPaise, inclusive.totalPaise], [99_900, 17_982, 117_882]);
    const odd = quote({ id: "p", interval: "MONTHLY", amountPaise: 101, taxInclusive: false }, 1800);
    assert.deepEqual([odd.gstPaise, odd.totalPaise], [18, 119], "rounded to the nearest paisa");
    assert.equal(quote({ id: "p", interval: "ANNUAL", amountPaise: 5000, taxInclusive: false }, 0).totalPaise, 5000);
  });
});

describe("setting up the page", () => {
  test("off by default; only plan managers see or change it", async () => {
    const view = ok(await call(superAdmin, "GET", "/platform/storefront"), "view");
    assert.equal(view.config.enabled, false);
    assert.equal(view.updatedAt, null);
    assert.deepEqual(view.cashfree, { TEST: false, LIVE: false });
    assert.ok(view.options.some((o: any) => o.id === plan.id) && !view.options.some((o: any) => o.id === placeholder.id));
    const viewer = await adminWith({ permissions: ["tenants.view"] });
    assert.equal(await status(call(viewer, "GET", "/platform/storefront")), 403);
    assert.equal(await status(save(base(), viewer)), 403);
  });

  test("refuses what customers must never see or could be misled by", async () => {
    const cases: Array<[string, unknown]> = [
      ["a placeholder", base({ items: [{ itemId: placeholder.id }] })],
      ["an item twice", base({ items: [{ itemId: plan.id }, { itemId: plan.id }] })],
      ["an add-on recommended", base({ items: [{ itemId: addon.id, recommended: true }] })],
      ["two recommended", base({ items: [{ itemId: plan.id, recommended: true }, { itemId: other.id, recommended: true }] })],
      ["payments without keys", base({ payments: { enabled: true, mode: "TEST" } })],
      ["contact sales with no email", base({ contactEmail: "" })],
      ["an unknown field (no prices in the page)", base({ priceOverride: 1 })],
      ["a price inside an item", base({ items: [{ itemId: plan.id, amountPaise: 1 }] })],
      ["GST over 50%", base({ gstRateBasisPoints: 6000 })],
    ];
    for (const [what, config] of cases) assert.equal(await status(save(config)), 400, what);
  });

  test("saves, audits, previews what customers see, and refuses a stale save", async () => {
    const before = ok(await call(superAdmin, "GET", "/platform/storefront"), "before");
    const view = ok(await save(base()), "save");
    assert.equal(view.config.headline, "Plans for growing teams");
    assert.deepEqual(view.preview.map((e: any) => e.itemId), [plan.id, other.id, addon.id], "in the order set");
    const first = view.preview[0];
    assert.equal(first.recommended, true);
    assert.deepEqual(first.quotes.map((q: any) => [q.interval, q.totalPaise]), [["MONTHLY", 117_882], ["ANNUAL", 1_178_820]]);
    assert.equal(first.annualSavingsPaise, 117_882 * 12 - 1_178_820);
    assert.equal(view.preview[2].quotes[0].totalPaise, 49_900, "GST-inclusive price unchanged");
    assert.equal(await status(call(superAdmin, "PUT", "/platform/storefront", { config: base(), basedOn: before.updatedAt })), 409, "based on an older version");
    assert.equal(await runAsSystem(() => prisma.platformAuditLog.count({ where: { action: "platform.storefront_updated", actorUserId: superAdmin.userId } })), 1);
  });

  test("only monthly hides items without a monthly price; an item taken off sale is hidden with a reason", async () => {
    let view = ok(await save(base({ intervals: "ANNUAL" })), "annual only");
    assert.deepEqual(view.preview.map((e: any) => e.itemId), [plan.id]);
    assert.ok(view.hidden.some((h: any) => h.itemId === other.id && /no current price/.test(h.reason)));
    await runAsSystem(() => prisma.catalogueItem.update({ where: { id: other.id }, data: { status: "ARCHIVED" } }));
    view = ok(await call(superAdmin, "GET", "/platform/storefront"), "view");
    assert.ok(view.hidden.some((h: any) => h.itemId === other.id && /archived/.test(h.reason)));
    await runAsSystem(() => prisma.catalogueItem.update({ where: { id: other.id }, data: { status: "ACTIVE" } }));
  });

  test("payments can be switched on once the server has the keys for that mode", async () => {
    process.env.CASHFREE_TEST_APP_ID = "test-app";
    process.env.CASHFREE_TEST_SECRET_KEY = "test-secret";
    const savedSeller = await runAsSystem(() => prisma.platformSetting.findUnique({ where: { key: SELLER_KEY } }));
    try {
      // Every payment gets a GST invoice: not without the seller's details.
      await runAsSystem(() => prisma.platformSetting.deleteMany({ where: { key: SELLER_KEY } }));
      assert.match(JSON.stringify((await save(base({ checkout: "SELF_SERVE", payments: { enabled: true, mode: "TEST" } }))).body), /invoice details/, "no seller details");
      await runAsSystem(() => prisma.platformSetting.create({ data: { key: SELLER_KEY, value: { legalName: "Zyva Test Technologies Pvt Ltd", gstin: "29AAACZ1234C1ZN", addressLine1: "2 MG Road", city: "Bengaluru", stateCode: "29", postalCode: "560001", sac: "998314", invoicePrefix: "ZT" } } }));
      assert.equal(await status(save(base({ payments: { enabled: true, mode: "LIVE" } }))), 400, "no live keys");
      const view = ok(await save(base({ checkout: "SELF_SERVE", payments: { enabled: true, mode: "TEST" } })), "test mode");
      assert.deepEqual(view.cashfree, { TEST: true, LIVE: false });
      assert.ok(!JSON.stringify(view).includes("test-secret"), "keys never leave the server");
    } finally {
      await runAsSystem(async () => {
        await prisma.platformSetting.deleteMany({ where: { key: SELLER_KEY } });
        if (savedSeller) await prisma.platformSetting.create({ data: { key: SELLER_KEY, value: savedSeller.value as object } });
      });
      delete process.env.CASHFREE_TEST_APP_ID;
      delete process.env.CASHFREE_TEST_SECRET_KEY;
    }
  });
});

describe("Plan & billing for an organisation", () => {
  test("owners see their plan, usage and the offer; members without billing.manage do not; another organisation is refused", async () => {
    ok(await save(base({ intervals: "BOTH" })), "reset");
    const mine = ok(await call(owner, "GET", `/organisations/${owner.organisationId}/billing`), "owner");
    assert.equal(mine.state, "none");
    assert.equal(mine.subscription, null);
    assert.equal(mine.usage.users.used, 1);
    assert.equal(mine.storefront.headline, "Plans for growing teams");
    assert.equal(mine.storefront.paymentsAvailable, false, "no checkout before Cashfree");
    assert.deepEqual(mine.storefront.items.map((e: any) => e.itemId), [plan.id, other.id, addon.id]);
    assert.equal(mine.storefront.items[0].quotes[0].totalPaise, 117_882);

    const agent = await createMember(owner, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "GET", `/organisations/${owner.organisationId}/billing`)).status, 403);
    const stranger = await createTenant("ShopOther");
    assert.equal((await call(stranger, "GET", `/organisations/${owner.organisationId}/billing`)).status === 200, false);

    ok(await save(base({ enabled: false })), "off");
    assert.equal(ok(await call(owner, "GET", `/organisations/${owner.organisationId}/billing`), "off").storefront, null);
  });

  test("shows the organisation's own subscription", async () => {
    const version = await runAsSystem(() => prisma.catalogueVersion.findFirstOrThrow({ where: { itemId: plan.id } }));
    await runAsSystem(() => prisma.$transaction(async (tx) => {
      const s = await tx.subscription.create({ data: { organisationId: owner.organisationId, status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodStart: new Date() } });
      await tx.subscriptionItem.create({ data: { subscriptionId: s.id, organisationId: owner.organisationId, itemId: plan.id, versionId: version.id, kind: "PLAN", code: "shop-plan", name: "Shop plan" } });
    }));
    const mine = ok(await call(owner, "GET", `/organisations/${owner.organisationId}/billing`), "owner");
    assert.equal(mine.state, "in_force");
    assert.equal(mine.subscription.status, "ACTIVE");
    assert.deepEqual(mine.subscription.items.map((i: any) => i.name), ["Shop plan"]);
    assert.equal(mine.subscription.changes, undefined, "admins' reasons are not shown");
  });
});
