// Subscriptions decide entitlements (Sprint 5b): features and limits from the subscription in force;
// core only (data kept) once it lapses; organisations without one keep the legacy rules.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { entitlementsFor } from "../src/modules/core/entitlements.js";
import { composeFeatures, FEATURE_KEYS, organisationFeatures, type FeatureMap } from "../src/modules/core/features.js";
import { assertWithinLimit, resolveLimit } from "../src/modules/core/limits.js";
import { subscriptionTerms, type SubscriptionTerms } from "../src/modules/core/subscription-terms.js";
import { cleanupTenants, createMember, createTenant, populateEveryTable, type Tenant } from "./fixtures.js";

const TAG = `e${randomUUID().slice(0, 6)}`;
const DAY = 86_400_000;
let app: INestApplication;
let baseUrl: string;
let core: string[];
let plan: { id: string; versionId: string };
let marketing: { id: string; versionId: string };
let seats: { id: string; versionId: string };

type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string }, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, { method, headers: { cookie: who.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}

async function sellable(kind: "PLAN" | "MODULE" | "ADDON", contents: object) {
  const item = await runAsSystem(() => prisma.catalogueItem.create({ data: {
    kind, code: `${TAG}-${kind.toLowerCase()}`, name: `Test ${kind.toLowerCase()}`, status: "ACTIVE", placeholder: false,
    versions: { create: { version: 1, status: "PUBLISHED", publishedAt: new Date(), contents } },
  }, include: { versions: true } }));
  return { id: item.id, versionId: item.versions[0]!.id, code: item.code, name: item.name, kind };
}

/** A subscription written straight to the database (the admin flow is tested in platform-subscriptions). */
async function subscribe(t: Tenant, extras: Array<{ item: Awaited<ReturnType<typeof sellable>>; quantity?: number }>, options: { source?: "TRIAL" | "COMPLIMENTARY"; start?: Date; end?: Date | null } = {}) {
  const source = options.source ?? "COMPLIMENTARY";
  const start = options.start ?? new Date();
  const end = options.end === undefined ? (source === "TRIAL" ? new Date(start.getTime() + 30 * DAY) : null) : options.end;
  return runAsSystem(() => prisma.$transaction(async (tx) => {
    const s = await tx.subscription.create({ data: { organisationId: t.organisationId, status: source === "TRIAL" ? "TRIALING" : "ACTIVE", source, currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt: source === "TRIAL" ? end : null } });
    const planRow = { ...(plan as any), kind: "PLAN", code: `${TAG}-plan`, name: "Test plan" };
    for (const { item, quantity } of [{ item: planRow, quantity: 1 }, ...extras]) {
      await tx.subscriptionItem.create({ data: { subscriptionId: s.id, organisationId: t.organisationId, itemId: item.id, versionId: item.versionId, kind: item.kind, code: item.code, name: item.name, quantity: quantity ?? 1 } });
    }
    return s;
  }));
}
const end = (subscriptionId: string) => runAsSystem(() => prisma.subscription.update({ where: { id: subscriptionId }, data: { status: "CANCELLED", endedAt: new Date() } }));

before(async () => {
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  core = (await runAsSystem(() => prisma.platformModule.findMany({ where: { core: true }, select: { key: true } }))).map((m) => m.key);
  // Communication and reports, no marketing; import/export on the list, the website form not.
  plan = await sellable("PLAN", { moduleKeys: [...core, "communication", "reports"], featureKeys: ["importExport"], limits: { users: 3, customers: 2, branches: 1, messagesPerMonth: 100, aiCreditsPerMonth: null } });
  marketing = await sellable("MODULE", { moduleKeys: ["marketing"], featureKeys: [], limits: {} });
  seats = await sellable("ADDON", { moduleKeys: [], featureKeys: [], limits: { users: 5 } });
});

after(async () => {
  await app?.close();
  await cleanupTenants();
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" DISABLE TRIGGER zyva_catalogue_version_frozen`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueVersion" WHERE "itemId" IN (SELECT "id" FROM "CatalogueItem" WHERE "code" LIKE $1)`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueItem" WHERE "code" LIKE $1`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" ENABLE TRIGGER zyva_catalogue_version_frozen`);
  }));
  await prisma.$disconnect();
});

describe("the rules, pure", () => {
  const allOn = Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) as FeatureMap;
  const catalogue = [{ key: "marketing", featureKeys: ["campaigns"] }, { key: "reports", featureKeys: ["reports", "aiInsights"] }];
  test("a subscription switches off what it does not include, and never switches anything on", () => {
    const resolved = composeFeatures({ ...allOn, reports: false }, {}, null, { catalogue, modules: new Set(["reports"]), featureKeys: new Set(["importExport"]) });
    assert.deepEqual(resolved.campaigns, { on: false, source: "subscription", modules: ["marketing"] }, "its module is not in the subscription");
    assert.deepEqual(resolved.reports, { on: false, source: "platform_default", modules: ["reports"] }, "off by default stays off");
    assert.equal(resolved.importExport.on, true, "on the plan's list");
    assert.deepEqual(resolved.leadCapture, { on: false, source: "subscription" }, "no module governs it and the plan does not list it");
  });
  test("a limit is the plan's value plus add-ons plus extra from Zyva; lapsed drops add-ons; unlimited stays unlimited", () => {
    const terms = (state: "in_force" | "lapsed", users: number | null): SubscriptionTerms => ({
      state, subscription: { id: "x", status: "ACTIVE", source: "COMPLIMENTARY", currentPeriodEnd: null, cancelAtPeriodEnd: false, endedAt: null }, plan: { code: "p", name: "P" },
      modules: new Set(), featureKeys: new Set(),
      planLimits: { users, customers: 0, branches: 1, messagesPerMonth: 0, aiCreditsPerMonth: 0 }, addons: { users: 10, customers: 0, branches: 0, messagesPerMonth: 0, aiCreditsPerMonth: 0 },
    });
    assert.deepEqual(resolveLimit(terms("in_force", 3), null, "users", 2), { max: 15, enforced: true, source: "subscription", planMax: 3, addons: 10, extra: 2 });
    assert.deepEqual(resolveLimit(terms("lapsed", 3), null, "users", 2), { max: 5, enforced: true, source: "lapsed", planMax: 3, addons: 0, extra: 2 });
    assert.equal(resolveLimit(terms("in_force", null), null, "users").max, null);
    assert.equal(resolveLimit(terms("in_force", 3), null, "branches").enforced, false, "not enforced yet, whatever the plan says");
    assert.equal(resolveLimit({ state: "none" }, { name: "Legacy", maxUsers: 4, maxCustomers: null }, "users").max, 4, "no subscription: the legacy plan");
  });
});

describe("an organisation with a subscription in force", () => {
  let t: Tenant;
  let subscriptionId: string;
  before(async () => {
    t = await createTenant("EntSubs");
    subscriptionId = (await subscribe(t, [{ item: seats as any, quantity: 1 }])).id;
  });

  test("features follow what it includes; the guard refuses the rest", async () => {
    const features = await organisationFeatures(t.organisationId, {});
    assert.equal(features.messaging, true);
    assert.equal(features.reports, true);
    assert.equal(features.importExport, true);
    assert.equal(features.campaigns, false, "marketing is not included");
    assert.equal(features.leadCapture, false);
    assert.equal(features.appointments, false);
    assert.equal((await call(t, "GET", `/organisations/${t.organisationId}/campaigns`)).status, 403);
    assert.equal((await call(t, "GET", `/organisations/${t.organisationId}/reports/summary`)).status, 200, "an included feature is not refused");
  });

  test("limits: plan 3 + add-on 5 + extra 1 = 9 members, enforced at the boundary", async () => {
    await runAsSystem(() => prisma.organisationLimitOverride.create({ data: { organisationId: t.organisationId, limitKey: "users", extra: 1, reason: "Test extra" } }));
    const e = (await entitlementsFor(t.organisationId))!;
    assert.equal(e.subscription.state, "in_force");
    assert.deepEqual(e.limits.users, { max: 9, enforced: true, source: "subscription", planMax: 3, addons: 5, extra: 1 });
    assert.equal(e.limits.customers.max, 2);
    // The owner is 1 member: 8 more fit, 9 do not.
    await runForTenant(t.organisationId, () => prisma.$transaction((tx) => assertWithinLimit(tx, t.organisationId, "users", 8)));
    await assert.rejects(runForTenant(t.organisationId, () => prisma.$transaction((tx) => assertWithinLimit(tx, t.organisationId, "users", 9))),
      (e: any) => e.getStatus?.() === 402 && /Test plan plan allows 9 team members \(including 5 from add-ons and 1 extra from Zyva\)/.test(e.message));
  });

  test("adding the marketing module turns campaigns on; removing it turns them off again", async () => {
    const row = await runAsSystem(() => prisma.subscriptionItem.create({ data: { subscriptionId, organisationId: t.organisationId, itemId: marketing.id, versionId: marketing.versionId, kind: "MODULE", code: `${TAG}-module`, name: "Test module" } }));
    assert.equal((await organisationFeatures(t.organisationId, {})).campaigns, true);
    assert.equal((await call(t, "GET", `/organisations/${t.organisationId}/campaigns`)).status, 200);
    await runAsSystem(() => prisma.subscriptionItem.update({ where: { id: row.id }, data: { removedAt: new Date() } }));
    assert.equal((await organisationFeatures(t.organisationId, {})).campaigns, false);
  });

  test("once it ends: core modules only, import and export kept, the plan's limit without add-ons, data kept", async () => {
    const customersBefore = await runAsSystem(() => prisma.customer.count({ where: { organisationId: t.organisationId } }));
    await end(subscriptionId);
    const terms = await subscriptionTerms(t.organisationId);
    assert.equal(terms.state, "lapsed");
    assert.deepEqual([...(terms as any).modules].sort(), [...core].sort());
    const features = await organisationFeatures(t.organisationId, {});
    assert.equal(features.messaging, false, "communication is not core");
    assert.equal(features.reports, false);
    assert.equal(features.importExport, true, "the registry keeps it, so data can be taken away");
    const e = (await entitlementsFor(t.organisationId))!;
    assert.deepEqual(e.limits.users, { max: 4, enforced: true, source: "lapsed", planMax: 3, addons: 0, extra: 1 });
    await assert.rejects(runForTenant(t.organisationId, () => prisma.$transaction((tx) => assertWithinLimit(tx, t.organisationId, "users", 4))),
      (e: any) => e.getStatus?.() === 402 && /subscription has ended/.test(e.message));
    assert.equal(await runAsSystem(() => prisma.customer.count({ where: { organisationId: t.organisationId } })), customersBefore, "nothing is deleted");
  });
});

describe("periods and the legacy rules", () => {
  test("a trial whose period has run out counts as lapsed, even before the job expires it", async () => {
    const t = await createTenant("EntTrial");
    await subscribe(t, [], { source: "TRIAL", start: new Date(Date.now() - 31 * DAY) });
    const terms = await subscriptionTerms(t.organisationId);
    assert.equal(terms.state, "lapsed");
    assert.equal((terms as any).subscription.status, "TRIALING");
    const running = await createTenant("EntTrialRunning");
    await subscribe(running, [], { source: "TRIAL" });
    assert.equal((await subscriptionTerms(running.organisationId)).state, "in_force");
  });

  test("an organisation that never subscribed keeps its legacy plan and switches", async () => {
    const t = await createTenant("EntLegacy");
    const e = (await entitlementsFor(t.organisationId))!;
    assert.deepEqual(e.subscription, { state: "none" });
    assert.equal(e.limits.users.source, "no_plan");
    assert.ok(FEATURE_KEYS.every((k) => e.features[k].source !== "subscription"));
  });
});

describe("module switches follow the subscription", () => {
  test("a templated organisation cannot switch on a module its plan does not include; it can switch included ones", async () => {
    const t = await createTenant("EntModules");
    await populateEveryTable(t); // a template profile, every available module enabled, and a fixture subscription (ended below)
    await runAsSystem(async () => {
      const live = await prisma.subscription.findMany({ where: { organisationId: t.organisationId, status: { in: ["ACTIVE", "TRIALING", "PAST_DUE"] } } });
      for (const s of live) await prisma.subscription.update({ where: { id: s.id }, data: { status: "CANCELLED", endedAt: new Date() } });
      await prisma.organisationModule.updateMany({ where: { organisationId: t.organisationId, moduleKey: { in: ["marketing", "communication"] } }, data: { status: "DISABLED" } });
    });
    await subscribe(t, []);
    const path = (key: string) => `/organisations/${t.organisationId}/workspace/modules/${key}`;
    const refused = await call(t, "PATCH", path("marketing"), { enabled: true });
    assert.equal(refused.status, 402);
    assert.equal(refused.body.code, "MODULE_NOT_IN_PLAN");
    assert.equal((await call(t, "PATCH", path("communication"), { enabled: true })).status, 200);
    const overview = (await call(t, "GET", `/organisations/${t.organisationId}/workspace`)).body;
    assert.equal(overview.modules.find((m: any) => m.key === "marketing").inPlan, false);
    assert.equal(overview.modules.find((m: any) => m.key === "communication").inPlan, true);
    // A member without settings.manage is refused before the plan is even considered.
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "PATCH", path("communication"), { enabled: false })).status, 403);
  });
});
