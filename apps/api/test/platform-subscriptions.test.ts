// Subscriptions before payments (Sprint 5a): trials and complimentary subscriptions to active
// catalogue plans, extras, cancelling, the state machine (also in the database), and isolation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { Prisma, prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { entitlementsFor } from "../src/modules/core/entitlements.js";
import { hashPassword } from "../src/modules/core/password.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { canTransition, TRIAL_DAYS } from "../src/modules/platform/platform-subscriptions.service.js";
import { cleanupTenants, createTenant, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
const IP_HEADER = "x-test-client-ip";
const TAG = `s${randomUUID().slice(0, 6)}`;

let app: INestApplication;
let baseUrl: string;
let lastOctet = 0;
const freshIp = () => `10.70.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
type Who = { cookie: string; ip: string; userId: string };
type Result = { status: number; body: any; text: string };
async function call(who: Who, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers: { cookie: who.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}), [IP_HEADER]: who.ip },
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

/** An active catalogue item with a published version (and a monthly price). */
async function sellable(kind: "PLAN" | "MODULE" | "BUNDLE" | "ADDON", contents: object, options: { status?: "ACTIVE" | "DRAFT"; placeholder?: boolean } = {}) {
  return runAsSystem(() => prisma.catalogueItem.create({ data: {
    kind, code: `${TAG}-${kind.toLowerCase()}-${randomUUID().slice(0, 4)}`, name: `Test ${kind.toLowerCase()}`, status: options.status ?? "ACTIVE", placeholder: options.placeholder ?? false,
    versions: { create: { version: 1, status: "PUBLISHED", publishedAt: new Date(), contents } },
    prices: { create: { interval: "MONTHLY", amountPaise: 99_900, effectiveFrom: new Date(Date.now() - 1000) } },
  } }));
}

let superAdmin: Who;
let a: Tenant;
let b: Tenant;
let plan: { id: string };
let draftPlan: { id: string };
let placeholderPlan: { id: string };
let marketing: { id: string };
let included: { id: string };
let seats: { id: string };

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  superAdmin = await adminWith({ superAdmin: true });
  [a, b] = await Promise.all([createTenant("SubsA"), createTenant("SubsB")]);
  const core = (await runAsSystem(() => prisma.platformModule.findMany({ where: { core: true }, select: { key: true } }))).map((m) => m.key);
  const limits = { users: 5, customers: 1000, branches: 1, messagesPerMonth: 100, aiCreditsPerMonth: 0 };
  plan = await sellable("PLAN", { moduleKeys: [...core, "communication"], featureKeys: [], limits });
  draftPlan = await sellable("PLAN", { moduleKeys: core, featureKeys: [], limits }, { status: "DRAFT" });
  placeholderPlan = await sellable("PLAN", { moduleKeys: core, featureKeys: [], limits }, { placeholder: true });
  marketing = await sellable("MODULE", { moduleKeys: ["marketing"] });
  included = await sellable("MODULE", { moduleKeys: ["communication"] });
  seats = await sellable("ADDON", { limits: { users: 5 } });
});

after(async () => {
  await app?.close();
  await cleanupTenants(); // subscriptions first: they point at the catalogue items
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

const path = (t: Tenant, rest = "") => `/platform/tenants/${t.organisationId}/subscription${rest}`;

describe("the state machine", () => {
  test("only the allowed transitions; ended is final", () => {
    assert.ok(canTransition("TRIALING", "ACTIVE") && canTransition("ACTIVE", "PAST_DUE") && canTransition("PAST_DUE", "ACTIVE"));
    for (const from of ["TRIALING", "ACTIVE", "PAST_DUE"] as const) assert.ok(canTransition(from, "CANCELLED") && canTransition(from, "EXPIRED"));
    assert.ok(!canTransition("ACTIVE", "TRIALING") && !canTransition("TRIALING", "PAST_DUE"));
    for (const from of ["CANCELLED", "EXPIRED"] as const) for (const to of ["TRIALING", "ACTIVE", "PAST_DUE", "CANCELLED", "EXPIRED"] as const) assert.ok(!canTransition(from, to));
  });
});

describe("starting a subscription", () => {
  test("only active, real plans; complimentary charges nothing and pins the version; one live at a time", async () => {
    const view = ok(await call(superAdmin, "GET", path(a)), "view");
    assert.equal(view.subscription, null);
    assert.ok(view.options.plans.some((p: any) => p.id === plan.id));
    assert.ok(!view.options.plans.some((p: any) => p.id === draftPlan.id || p.id === placeholderPlan.id), "drafts and placeholders are not offered");

    for (const id of [draftPlan.id, placeholderPlan.id, marketing.id]) {
      assert.equal(await status(call(superAdmin, "POST", path(a), { source: "COMPLIMENTARY", planItemId: id, reason: "Not a usable plan" })), 400);
    }
    assert.equal(await status(call(superAdmin, "POST", path(a), { source: "COMPLIMENTARY", planItemId: plan.id })), 400, "reason required");
    assert.equal(await status(call(superAdmin, "POST", path(a), { source: "MANUAL", planItemId: plan.id, reason: "Paid by cheque" })), 400, "paid subscriptions wait for payments");
    assert.equal(await status(call(superAdmin, "POST", path(a), { source: "COMPLIMENTARY", planItemId: plan.id, addons: [{ itemId: included.id }], reason: "Double charge" })), 400, "already in the plan");
    assert.equal(await status(call(superAdmin, "POST", path(a), { source: "COMPLIMENTARY", planItemId: plan.id, addons: [{ itemId: seats.id }, { itemId: seats.id }], reason: "Listed twice" })), 400);

    const started = ok(await call(superAdmin, "POST", path(a), { source: "COMPLIMENTARY", planItemId: plan.id, addons: [{ itemId: seats.id, quantity: 2 }], reason: "Partner clinic, agreement 12" }), "start");
    const s = started.subscription;
    assert.equal(s.status, "ACTIVE");
    assert.equal(s.source, "COMPLIMENTARY");
    assert.equal(s.currentPeriodEnd, null, "no end unless given");
    assert.deepEqual(s.items.map((i: any) => [i.kind, i.quantity, i.unitAmountPaise, i.priceId]), [["PLAN", 1, 0, null], ["ADDON", 2, 0, null]]);
    const published = await runAsSystem(() => prisma.catalogueVersion.findFirstOrThrow({ where: { itemId: plan.id, status: "PUBLISHED" } }));
    assert.equal(s.items[0].versionId, published.id);
    assert.equal(started.changes[0].action, "created");
    assert.equal(started.changes[0].reason, "Partner clinic, agreement 12");

    const again = await call(superAdmin, "POST", path(a), { source: "TRIAL", planItemId: plan.id, reason: "Second one" });
    assert.equal(again.status, 409);
    const audit = await runAsSystem(() => prisma.platformAuditLog.count({ where: { action: "platform.subscription_complimentary_started", targetId: s.id } }));
    assert.equal(audit, 1);
  });

  test("a trial lasts 30 days, always", async () => {
    assert.equal(await status(call(superAdmin, "POST", path(b), { source: "TRIAL", planItemId: plan.id, endsAt: new Date(Date.now() + 86_400_000 * 90).toISOString(), reason: "Longer trial" })), 400);
    const t = ok(await call(superAdmin, "POST", path(b), { source: "TRIAL", planItemId: plan.id, reason: "Sales demo follow-up" }), "trial").subscription;
    assert.equal(t.status, "TRIALING");
    const days = (new Date(t.trialEndsAt).getTime() - new Date(t.currentPeriodStart).getTime()) / 86_400_000;
    assert.equal(days, TRIAL_DAYS);
    assert.equal(t.currentPeriodEnd, t.trialEndsAt);
  });

  test("the subscription now decides the organisation's limits (5b)", async () => {
    const entitlements = await entitlementsFor(a.organisationId);
    assert.equal(entitlements!.subscription.state, "in_force");
    assert.deepEqual(entitlements!.limits.users, { max: 15, enforced: true, source: "subscription", planMax: 5, addons: 10, extra: 0 }, "plan 5 + two packs of 5");
    const detail = ok(await call(superAdmin, "GET", `/platform/tenants/${a.organisationId}`), "detail");
    assert.equal(detail.entitlements.subscription.state, "in_force", "the admin console is told why");
    assert.equal(detail.entitlements.limits.users.source, "subscription");
  });
});

describe("extras and cancelling", () => {
  test("add and remove extras; the plan stays", async () => {
    const added = ok(await call(superAdmin, "POST", path(a, "/items"), { itemId: marketing.id, reason: "Campaign pilot" }), "add");
    const row = added.subscription.items.find((i: any) => i.itemId === marketing.id);
    assert.ok(row && !row.removedAt);
    assert.equal(await status(call(superAdmin, "POST", path(a, "/items"), { itemId: marketing.id, reason: "Add it again" })), 400);
    assert.equal(await status(call(superAdmin, "POST", path(a, "/items"), { itemId: included.id, reason: "Already in plan" })), 400);
    const removed = ok(await call(superAdmin, "POST", path(a, `/items/${row.id}/remove`), { reason: "Pilot over" }), "remove");
    assert.ok(removed.subscription.items.find((i: any) => i.id === row.id).removedAt);
    assert.equal(await status(call(superAdmin, "POST", path(a, `/items/${row.id}/remove`), { reason: "Remove again" })), 400);
    const planRow = removed.subscription.items.find((i: any) => i.kind === "PLAN");
    assert.equal(await status(call(superAdmin, "POST", path(a, `/items/${planRow.id}/remove`), { reason: "No plan please" })), 400);
    assert.deepEqual(removed.changes.slice(0, 2).map((c: any) => c.action), ["item_removed", "item_added"]);
  });

  test("cancel at period end needs a period; cancel now ends it, and a new one can start", async () => {
    assert.equal(await status(call(superAdmin, "POST", path(a, "/cancel"), { reason: "End with period", atPeriodEnd: true })), 400, "complimentary without an end");
    ok(await call(superAdmin, "POST", path(b, "/cancel"), { reason: "Trial user asked", atPeriodEnd: true }), "schedule");
    const scheduled = await runAsSystem(() => prisma.subscription.findFirstOrThrow({ where: { organisationId: b.organisationId } }));
    assert.equal(scheduled.cancelAtPeriodEnd, true);
    assert.equal(scheduled.status, "TRIALING", "still running until the end");

    const cancelled = ok(await call(superAdmin, "POST", path(a, "/cancel"), { reason: "Agreement ended" }), "cancel now").subscription;
    assert.equal(cancelled.status, "CANCELLED");
    assert.ok(cancelled.endedAt);
    assert.equal(cancelled.live, false);
    assert.equal(await status(call(superAdmin, "POST", path(a, "/cancel"), { reason: "Cancel again" })), 400);
    assert.equal(await status(call(superAdmin, "POST", path(a, "/items"), { itemId: seats.id, reason: "After the end" })), 400);
    const restarted = ok(await call(superAdmin, "POST", path(a), { source: "COMPLIMENTARY", planItemId: plan.id, reason: "New agreement 13" }), "restart");
    assert.equal(restarted.subscription.status, "ACTIVE");
    ok(await call(superAdmin, "POST", path(a, "/cancel"), { reason: "Tidy up after test" }), "cancel");
  });
});

describe("the database keeps the rules", () => {
  test("no forbidden transitions, no deletes, no edits to sold items, an append-only log", async () => {
    const ended = await runAsSystem(() => prisma.subscription.findFirstOrThrow({ where: { organisationId: a.organisationId, status: "CANCELLED" }, include: { items: true } }));
    await assert.rejects(runAsSystem(() => prisma.subscription.update({ where: { id: ended.id }, data: { status: "ACTIVE", endedAt: null } })), /cannot change to|has ended/);
    await assert.rejects(runAsSystem(() => prisma.subscription.delete({ where: { id: ended.id } })));
    await assert.rejects(runAsSystem(() => prisma.subscriptionItem.update({ where: { id: ended.items[0]!.id }, data: { unitAmountPaise: 1 } })));
    const change = await runAsSystem(() => prisma.subscriptionChange.findFirstOrThrow({ where: { subscriptionId: ended.id } }));
    await assert.rejects(runAsSystem(() => prisma.subscriptionChange.update({ where: { id: change.id }, data: { reason: "rewritten" } })));
    // Two live subscriptions for one organisation are refused by the database, whatever the code does.
    await assert.rejects(runAsSystem(() => prisma.subscription.create({ data: { organisationId: b.organisationId, status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodStart: new Date() } })),
      (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002");
  });
});

describe("who can see and change subscriptions", () => {
  test("managers only, in scope; an organisation reads only its own and writes nothing", async () => {
    const viewer = await adminWith({ permissions: ["tenants.view"] });
    ok(await call(viewer, "GET", path(b)), "a viewer can look");
    assert.equal(await status(call(viewer, "POST", path(b, "/cancel"), { reason: "Viewer tries" })), 403);
    const scoped = await adminWith({ permissions: ["tenants.view", "tenants.manage"], organisationIds: [a.organisationId] });
    assert.equal(await status(call(scoped, "GET", path(b))), 404);
    assert.equal(await status(call(scoped, "POST", path(b, "/cancel"), { reason: "Out of scope" })), 404);

    const [own, others, changes] = await runForTenant(b.organisationId, () => Promise.all([
      prisma.subscription.count({ where: { organisationId: b.organisationId } }),
      prisma.subscription.count({ where: { organisationId: { not: b.organisationId } } }),
      prisma.subscriptionChange.count(),
    ]));
    assert.ok(own >= 1);
    assert.equal(others, 0);
    assert.equal(changes, 0, "the change log, with admins' reasons, is admin-only");
    await assert.rejects(runForTenant(b.organisationId, () => prisma.subscription.create({ data: { organisationId: b.organisationId, status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodStart: new Date() } })));
  });
});
