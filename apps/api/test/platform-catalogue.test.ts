// The commercial catalogue: content rules per kind, drafts and frozen published versions, prices
// that are never edited, activation guards (placeholders), discounts, permissions and isolation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { hashPassword } from "../src/modules/core/password.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { contentProblems } from "../src/modules/platform/platform-catalogue.service.js";
import { cleanupTenants, createTenant, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
const IP_HEADER = "x-test-client-ip";
const TAG = `t${randomUUID().slice(0, 6)}`;
const code = (name: string) => `${TAG}-${name}`;

let app: INestApplication;
let baseUrl: string;
let lastOctet = 0;
const freshIp = () => `10.69.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
type Who = { cookie: string; ip: string };
type Result = { status: number; body: any; text: string };
async function call(who: Who | null, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), [IP_HEADER]: who?.ip ?? freshIp() },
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

async function adminWith(options: { superAdmin?: boolean; permissions?: string[]; organisationIds?: string[] }): Promise<Who & { userId: string }> {
  const address = `rls-test+${randomUUID()}@${DOMAIN}`;
  const secret = newTotpSecret();
  const user = await runAsSystem(async () => prisma.user.create({ data: {
    email: address, emailNormalized: address, fullName: "Catalogue Admin", passwordHash: await hashPassword(PASSWORD), emailVerifiedAt: new Date(),
    mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaEnabledAt: new Date(),
  } }));
  trackUser(user.id);
  let roleId: string | null = null;
  if (options.permissions) {
    const role = await runAsSystem(() => prisma.platformRole.create({ data: { name: `Catalogue test ${randomUUID().slice(0, 8)}`, permissions: options.permissions! } }));
    trackPlatformRole(role.id);
    roleId = role.id;
  }
  await runAsSystem(() => prisma.platformAdmin.create({ data: {
    userId: user.id, superAdmin: options.superAdmin ?? false, roleId,
    ...(options.organisationIds ? { scopes: { create: options.organisationIds.map((organisationId) => ({ organisationId })) } } : {}),
  } }));
  const ip = freshIp();
  const first = ok(await call({ cookie: "", ip }, "POST", "/platform/auth/login", { email: address, password: PASSWORD }), "login");
  const second = await fetch(`${baseUrl}/platform/auth/mfa/verify`, { method: "POST", headers: { "content-type": "application/json", [IP_HEADER]: ip }, body: JSON.stringify({ mfaToken: first.mfaToken, code: hotp(base32Decode(secret), currentStep()) }) });
  assert.equal(second.status, 200);
  return { cookie: second.headers.getSetCookie().find((c) => c.startsWith("zyva_admin_session="))!.split(";")[0]!, ip, userId: user.id };
}

let superAdmin: Awaited<ReturnType<typeof adminWith>>;
let tenant: Tenant;
let core: string[];

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  superAdmin = await adminWith({ superAdmin: true });
  tenant = await createTenant("Catalogue");
  core = (await runAsSystem(() => prisma.platformModule.findMany({ where: { core: true, availability: { not: "RETIRED" } }, select: { key: true } }))).map((m) => m.key);
});

after(async () => {
  await app?.close();
  // Published versions and started prices cannot be removed (triggers); the tests' role owns the
  // tables, so it lifts the triggers inside one transaction to remove what the tests made.
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" DISABLE TRIGGER zyva_catalogue_version_frozen`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CataloguePrice" DISABLE TRIGGER zyva_price_immutable`);
    await tx.$executeRawUnsafe(`DELETE FROM "CataloguePrice" WHERE "itemId" IN (SELECT "id" FROM "CatalogueItem" WHERE "code" LIKE $1)`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueVersion" WHERE "itemId" IN (SELECT "id" FROM "CatalogueItem" WHERE "code" LIKE $1)`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueItem" WHERE "code" LIKE $1`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueDiscount" WHERE "code" LIKE $1`, `${TAG.toUpperCase()}%`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" ENABLE TRIGGER zyva_catalogue_version_frozen`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CataloguePrice" ENABLE TRIGGER zyva_price_immutable`);
  }));
  await cleanupTenants();
  delete process.env.CLIENT_IP_HEADER;
  await prisma.$disconnect();
});

describe("content rules", () => {
  const modules = [
    { key: "crm", core: true, dependencies: [], featureKeys: [], availability: "AVAILABLE" },
    { key: "marketing", core: false, dependencies: ["communication"], featureKeys: ["campaigns"], availability: "AVAILABLE" },
    { key: "communication", core: false, dependencies: ["crm"], featureKeys: ["messaging"], availability: "AVAILABLE" },
    { key: "old", core: false, dependencies: [], featureKeys: [], availability: "RETIRED" },
  ];
  const c = (moduleKeys: string[], featureKeys: string[] = [], limits: Record<string, number | null> = {}) => ({ moduleKeys, featureKeys, limits });

  test("a plan: every core module, dependencies included, registry keys only", () => {
    const allLimits = { users: 5, customers: null, branches: 1, messagesPerMonth: 100, aiCreditsPerMonth: 0 };
    assert.deepEqual(contentProblems("PLAN", c(["crm", "communication", "marketing"], ["importExport"], allLimits), modules), []);
    assert.deepEqual(contentProblems("PLAN", c(["crm"], [], { users: 5, customers: null }), modules),
      ["Set branches (a number, or unlimited)", "Set messages a month (a number, or unlimited)", "Set AI credits a month (a number, or unlimited)"], "missing never means unlimited");
    assert.deepEqual(contentProblems("PLAN", c(["marketing"], ["campaigns", "nope"], { seats: 1 }), modules), [
      'Feature "campaigns" comes with its module: include the module instead', 'Unknown feature "nope"', 'Unknown limit "seats"',
      'A plan includes every core module: add "crm"', 'Module "marketing" needs "communication"',
      "Set team members (a number, or unlimited)", "Set customers (a number, or unlimited)", "Set branches (a number, or unlimited)",
      "Set messages a month (a number, or unlimited)", "Set AI credits a month (a number, or unlimited)",
    ]);
    assert.deepEqual(contentProblems("PLAN", c(["crm", "old", "ghost", "crm"], [], allLimits), modules), ["A module is listed twice", 'Module "old" is retired', 'Unknown module "ghost"']);
  });

  test("modules and bundles sell non-core modules only; add-ons add one limit", () => {
    assert.deepEqual(contentProblems("MODULE", c(["marketing"]), modules), []);
    assert.deepEqual(contentProblems("MODULE", c(["crm"], [], { users: 1 }), modules), ['Module "crm" is core: every plan already includes it', "A module item has modules only: no separate features or limits"]);
    assert.deepEqual(contentProblems("BUNDLE", c(["marketing"]), modules), ["A bundle has at least two modules"]);
    assert.deepEqual(contentProblems("ADDON", c([], [], { users: 5 }), modules), []);
    for (const bad of [c([], [], {}), c([], [], { users: 0 }), c([], [], { users: null }), c([], [], { users: 1, customers: 1 }), c(["marketing"], [], { users: 1 })]) {
      assert.ok(contentProblems("ADDON", bad, modules).length > 0, JSON.stringify(bad));
    }
  });
});

describe("items and versions", () => {
  test("a draft can be saved with problems but not published; a published version is frozen", async () => {
    const created = ok(await call(superAdmin, "POST", "/platform/catalogue/items", { kind: "PLAN", code: code("plan"), name: "Test plan" }), "create");
    assert.deepEqual(created.versions[0].contents.moduleKeys.sort(), [...core].sort(), "a new plan starts with the core modules");
    assert.equal(await status(call(superAdmin, "POST", "/platform/catalogue/items", { kind: "PLAN", code: code("plan"), name: "Again" })), 400, "codes are unique");
    assert.equal(await status(call(superAdmin, "POST", "/platform/catalogue/items", { kind: "PLAN", code: "Bad Code", name: "Bad" })), 400);

    const draft = created.versions[0];
    const saved = ok(await call(superAdmin, "PUT", `/platform/catalogue/items/${created.id}/versions/${draft.id}`, { moduleKeys: [], limits: { users: 5 } }), "save with problems");
    assert.ok(saved.versions[0].problems.some((p: string) => p.startsWith("A plan includes every core module")));
    const refused = await call(superAdmin, "POST", `/platform/catalogue/items/${created.id}/versions/${draft.id}/publish`);
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /Fix these first/);

    ok(await call(superAdmin, "PUT", `/platform/catalogue/items/${created.id}/versions/${draft.id}`, { moduleKeys: core, featureKeys: ["importExport"], limits: { users: 5, customers: null, branches: 1, messagesPerMonth: 100, aiCreditsPerMonth: 0 } }), "fix");
    const published = ok(await call(superAdmin, "POST", `/platform/catalogue/items/${created.id}/versions/${draft.id}/publish`), "publish");
    assert.equal(published.versions[0].status, "PUBLISHED");
    assert.equal(await status(call(superAdmin, "PUT", `/platform/catalogue/items/${created.id}/versions/${draft.id}`, { moduleKeys: core })), 400, "the API refuses");
    await assert.rejects(runAsSystem(() => prisma.catalogueVersion.update({ where: { id: draft.id }, data: { contents: { moduleKeys: [] } } })), "and so does the database");
    await assert.rejects(runAsSystem(() => prisma.catalogueVersion.delete({ where: { id: draft.id } })));

    const v2 = ok(await call(superAdmin, "POST", `/platform/catalogue/items/${created.id}/versions`), "new version");
    assert.equal(v2.versions[0].version, 2);
    assert.deepEqual(v2.versions[0].contents.limits, { users: 5, customers: null, branches: 1, messagesPerMonth: 100, aiCreditsPerMonth: 0 }, "copied from the published version");
    assert.equal(await status(call(superAdmin, "POST", `/platform/catalogue/items/${created.id}/versions`)), 400, "one draft at a time");
    const after2 = ok(await call(superAdmin, "POST", `/platform/catalogue/items/${created.id}/versions/${v2.versions[0].id}/publish`), "publish v2");
    assert.deepEqual(after2.versions.map((v: any) => [v.version, v.status]), [[2, "PUBLISHED"], [1, "RETIRED"]]);
  });
});

describe("prices", () => {
  test("a new price ends the current one; scheduled prices can be removed; nothing is edited", async () => {
    const item = ok(await call(superAdmin, "POST", "/platform/catalogue/items", { kind: "ADDON", code: code("addon"), name: "Test add-on" }), "create");
    const path = `/platform/catalogue/items/${item.id}/prices`;
    assert.equal(await status(call(superAdmin, "POST", path, { interval: "MONTHLY", amountPaise: -1 })), 400);
    assert.equal(await status(call(superAdmin, "POST", path, { interval: "MONTHLY", amountPaise: 2_000_000_000 })), 400);
    assert.equal(await status(call(superAdmin, "POST", path, { interval: "MONTHLY", amountPaise: 100, effectiveFrom: "2020-01-01" })), 400, "not in the past");

    const first = ok(await call(superAdmin, "POST", path, { interval: "MONTHLY", amountPaise: 49_900 }), "current price");
    const current = first.prices.find((p: any) => p.state === "current");
    assert.equal(current.amountPaise, 49_900);
    const later = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const scheduled = ok(await call(superAdmin, "POST", path, { interval: "MONTHLY", amountPaise: 59_900, effectiveFrom: later }), "scheduled price");
    assert.equal(scheduled.prices.find((p: any) => p.id === current.id).effectiveTo, later, "the current price ends when the new one starts");
    assert.equal(await status(call(superAdmin, "POST", path, { interval: "MONTHLY", amountPaise: 1, effectiveFrom: new Date(Date.now() + 86_400_000).toISOString() })), 400, "a later price is already scheduled");
    ok(await call(superAdmin, "POST", path, { interval: "ANNUAL", amountPaise: 499_000 }), "another interval is independent");

    const future = scheduled.prices.find((p: any) => p.state === "scheduled");
    const removed = ok(await call(superAdmin, "DELETE", `${path}/${future.id}`), "remove the scheduled price");
    assert.equal(removed.prices.find((p: any) => p.id === current.id).effectiveTo, null, "the current price runs on");
    assert.equal(await status(call(superAdmin, "DELETE", `${path}/${current.id}`)), 400, "a price in effect stays");
    await assert.rejects(runAsSystem(() => prisma.cataloguePrice.update({ where: { id: current.id }, data: { amountPaise: 1 } })), "the database refuses edits");
    await assert.rejects(runAsSystem(() => prisma.cataloguePrice.delete({ where: { id: current.id } })));
    const audit = await runAsSystem(() => prisma.platformAuditLog.count({ where: { action: { in: ["platform.catalogue_price_added", "platform.catalogue_price_removed"] }, actorUserId: superAdmin.userId } }));
    assert.ok(audit >= 4);
  });

  test("activation needs a published version, a current price and no placeholder flag; no way back to draft", async () => {
    const item = ok(await call(superAdmin, "POST", "/platform/catalogue/items", { kind: "MODULE", code: code("module"), name: "Test module", placeholder: true }), "create");
    const modules = await runAsSystem(() => prisma.platformModule.findFirstOrThrow({ where: { core: false, availability: "AVAILABLE" }, select: { key: true } }));
    const path = `/platform/catalogue/items/${item.id}`;
    const refused = async (message: RegExp) => { const r = await call(superAdmin, "PATCH", path, { status: "ACTIVE" }); assert.equal(r.status, 400); assert.match(r.body.message, message); };
    await refused(/placeholder/);
    ok(await call(superAdmin, "PATCH", path, { placeholder: false }), "real values now");
    assert.equal(await status(call(superAdmin, "PATCH", path, { placeholder: true })), 400, "never back to placeholder");
    await refused(/Publish a version/);
    ok(await call(superAdmin, "PUT", `${path}/versions/${item.versions[0].id}`, { moduleKeys: [modules.key] }), "contents");
    ok(await call(superAdmin, "POST", `${path}/versions/${item.versions[0].id}/publish`), "publish");
    await refused(/current price/);
    ok(await call(superAdmin, "POST", `${path}/prices`, { interval: "MONTHLY", amountPaise: 0 }), "free is a price");
    assert.equal(ok(await call(superAdmin, "PATCH", path, { status: "ACTIVE" }), "activate").status, "ACTIVE");
    assert.equal(await status(call(superAdmin, "PATCH", path, { status: "DRAFT" })), 400);
    assert.equal(await status(call(superAdmin, "PATCH", path, { code: code("renamed") })), 400, "the code never changes");
    assert.equal(ok(await call(superAdmin, "PATCH", path, { status: "ARCHIVED" }), "archive").status, "ARCHIVED");
  });
});

describe("discounts", () => {
  test("validated, upper-cased, and placeholders cannot go live", async () => {
    const base = { name: "Test discount", kind: "PERCENT", value: 1500 };
    assert.equal(await status(call(superAdmin, "POST", "/platform/catalogue/discounts", { ...base, code: `${TAG}big`, value: 10_001 })), 400, "at most 100%");
    assert.equal(await status(call(superAdmin, "POST", "/platform/catalogue/discounts", { ...base, code: `${TAG}ghost`, appliesTo: ["no-such-item"] })), 400);
    assert.equal(await status(call(superAdmin, "POST", "/platform/catalogue/discounts", { ...base, code: `${TAG}when`, validFrom: "2030-01-02", validTo: "2030-01-01" })), 400);
    const created = ok(await call(superAdmin, "POST", "/platform/catalogue/discounts", { ...base, code: `${TAG}save`, placeholder: true }), "create");
    assert.equal(created.code, `${TAG}SAVE`.toUpperCase());
    assert.equal(await status(call(superAdmin, "POST", "/platform/catalogue/discounts", { ...base, code: `${TAG}SAVE` })), 400, "codes are unique");
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/catalogue/discounts/${created.id}`, { status: "ACTIVE" })), 400);
    assert.equal(ok(await call(superAdmin, "PATCH", `/platform/catalogue/discounts/${created.id}`, { status: "ACTIVE", placeholder: false }), "activate").status, "ACTIVE");
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/catalogue/discounts/${created.id}`, { value: 9000 })), 400, "the amount is fixed once created");
  });
});

describe("who can see and change the catalogue", () => {
  test("plans.manage only; a scoped admin never has it; organisations cannot read it", async () => {
    const viewer = await adminWith({ permissions: ["tenants.view", "tenants.manage"] });
    assert.equal(await status(call(viewer, "GET", "/platform/catalogue/items")), 403);
    assert.equal(await status(call(viewer, "POST", "/platform/catalogue/items", { kind: "PLAN", code: code("sneaky"), name: "Sneaky" })), 403);
    const scoped = await adminWith({ permissions: ["tenants.view", "plans.manage"], organisationIds: [tenant.organisationId] });
    assert.equal(await status(call(scoped, "GET", "/platform/catalogue/items")), 403, "plans.manage is platform-wide, so a scoped admin loses it");
    const manager = await adminWith({ permissions: ["plans.manage"] });
    ok(await call(manager, "GET", "/platform/catalogue/items?kind=PLAN"), "a plans manager can");

    const [items, prices, discounts] = await runForTenant(tenant.organisationId, () => Promise.all([prisma.catalogueItem.count(), prisma.cataloguePrice.count(), prisma.catalogueDiscount.count()]));
    assert.equal(items + prices + discounts, 0);
    await assert.rejects(runForTenant(tenant.organisationId, () => prisma.catalogueItem.create({ data: { kind: "PLAN", code: code("tenant"), name: "From a tenant" } })));
  });
});
