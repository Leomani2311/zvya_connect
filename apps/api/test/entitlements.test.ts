// One entitlement check: features and limits resolved by one rule each, with the layer that decided
// them, and the guards and limit checks agreeing with it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { prisma, runAsSystem } from "@zyva/database";
import { entitlementsFor } from "../src/modules/core/entitlements.js";
import { composeFeatures, FEATURE_KEYS, organisationFeatures, resolveFeatures, type FeatureMap } from "../src/modules/core/features.js";
import { assertWithinLimit, limitFromPlan } from "../src/modules/core/limits.js";
import { cleanupTenants, createTenant, populateEveryTable, trackPlan, type Tenant } from "./fixtures.js";

const allOn = Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])) as FeatureMap;
const catalogue = [
  { key: "reports", featureKeys: ["reports", "aiInsights"] },
  { key: "insightsPlus", featureKeys: ["aiInsights"] },
  { key: "marketing", featureKeys: ["campaigns"] },
];

let plain: Tenant;
let templated: Tenant;

before(async () => {
  [plain, templated] = await Promise.all([createTenant("EntPlain"), createTenant("EntTemplated")]);
  await populateEveryTable(templated); // a template profile, every available module enabled
});

after(async () => {
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("the feature rule", () => {
  test("default, then the organisation's switch, then modules, naming the layer that decided", () => {
    const resolved = composeFeatures({ ...allOn, campaigns: false, reports: true }, { appointments: false, campaigns: true }, { catalogue, enabled: new Set(["insightsPlus"]) });
    assert.deepEqual(resolved.messaging, { on: true, source: "platform_default" });
    assert.deepEqual(resolved.appointments, { on: false, source: "organisation_override" });
    assert.deepEqual(resolved.reports, { on: false, source: "module", modules: ["reports"] }, "its only module is off");
    assert.deepEqual(resolved.aiInsights, { on: true, source: "platform_default", modules: ["reports", "insightsPlus"] }, "one enabled module is enough");
    assert.deepEqual(resolved.campaigns, { on: false, source: "module", modules: ["marketing"] }, "the switch allows it; its module is off");
  });

  test("a module never turns on what an earlier layer turned off", () => {
    const resolved = composeFeatures({ ...allOn, reports: false }, { campaigns: false }, { catalogue, enabled: new Set(["reports", "marketing"]) });
    assert.deepEqual(resolved.reports, { on: false, source: "platform_default", modules: ["reports"] });
    assert.deepEqual(resolved.campaigns, { on: false, source: "organisation_override", modules: ["marketing"] });
  });

  test("without a template, modules play no part", () => {
    const resolved = composeFeatures(allOn, {}, null);
    assert.ok(FEATURE_KEYS.every((k) => resolved[k].on && resolved[k].source === "platform_default" && !resolved[k].modules));
  });
});

describe("the limit rule", () => {
  const plan = { name: "Test", maxUsers: 3, maxCustomers: null };
  test("a plan sets enforced limits; a null column is unlimited", () => {
    assert.deepEqual(limitFromPlan(plan, "users"), { max: 3, enforced: true, source: "plan" });
    assert.deepEqual(limitFromPlan(plan, "customers"), { max: null, enforced: true, source: "plan" });
  });
  test("no plan is the legacy unlimited, labelled as such", () => {
    assert.deepEqual(limitFromPlan(null, "users"), { max: null, enforced: true, source: "no_plan" });
  });
  test("limits the server does not check yet say so, whatever the plan", () => {
    for (const key of ["branches", "messagesPerMonth", "aiCreditsPerMonth"] as const) {
      assert.deepEqual(limitFromPlan(plan, key), { max: null, enforced: false, source: "not_enforced" });
    }
  });
});

describe("the check agrees with what the server enforces", () => {
  test("organisationFeatures is resolveFeatures, for a plain and a templated organisation", async () => {
    for (const tenant of [plain, templated]) {
      const org = await runAsSystem(() => prisma.organisation.findUniqueOrThrow({ where: { id: tenant.organisationId }, select: { featureOverrides: true } }));
      const resolved = await resolveFeatures(tenant.organisationId, org.featureOverrides);
      const enforced = await organisationFeatures(tenant.organisationId, org.featureOverrides);
      assert.deepEqual(enforced, Object.fromEntries(FEATURE_KEYS.map((k) => [k, resolved[k].on])));
    }
  });

  test("switching a module off is reported as the module, and the guard's answer follows", async () => {
    const governing = await runAsSystem(() => prisma.platformModule.findFirstOrThrow({ where: { featureKeys: { has: "campaigns" } }, select: { key: true } }));
    await runAsSystem(() => prisma.organisationModule.updateMany({ where: { organisationId: templated.organisationId, moduleKey: governing.key }, data: { status: "DISABLED" } }));
    const entitlements = await entitlementsFor(templated.organisationId);
    assert.equal(entitlements!.features.campaigns.on, false);
    assert.equal(entitlements!.features.campaigns.source, "module");
    assert.ok(entitlements!.features.campaigns.modules!.includes(governing.key));
    assert.equal((await organisationFeatures(templated.organisationId, {})).campaigns, false);
    await runAsSystem(() => prisma.organisationModule.updateMany({ where: { organisationId: templated.organisationId, moduleKey: governing.key }, data: { status: "ENABLED" } }));
  });

  test("an organisation's switch is reported as the override", async () => {
    await runAsSystem(() => prisma.organisation.update({ where: { id: plain.organisationId }, data: { featureOverrides: { reports: false } } }));
    const entitlements = await entitlementsFor(plain.organisationId);
    assert.deepEqual(entitlements!.features.reports, { on: false, source: "organisation_override" });
    await runAsSystem(() => prisma.organisation.update({ where: { id: plain.organisationId }, data: { featureOverrides: {} } }));
  });

  test("limits come from the plan, and assertWithinLimit stops exactly at the limit", async () => {
    const plan = await runAsSystem(() => prisma.plan.create({ data: { code: `ent-${randomUUID().slice(0, 8)}`, name: "Entitlement test", maxUsers: 1, maxCustomers: null } }));
    trackPlan(plan.id);
    await runAsSystem(() => prisma.organisation.update({ where: { id: plain.organisationId }, data: { planId: plan.id } }));
    const entitlements = await entitlementsFor(plain.organisationId);
    assert.equal(entitlements!.plan?.id, plan.id);
    assert.deepEqual(entitlements!.limits.users, { max: 1, enforced: true, source: "plan" });
    assert.deepEqual(entitlements!.limits.customers, { max: null, enforced: true, source: "plan" });
    assert.equal(entitlements!.limits.branches.source, "not_enforced");

    // The owner is the one member: adding nobody is fine, adding one more is refused with 402.
    await runAsSystem(() => prisma.$transaction((tx) => assertWithinLimit(tx, plain.organisationId, "users", 0)));
    await assert.rejects(runAsSystem(() => prisma.$transaction((tx) => assertWithinLimit(tx, plain.organisationId, "users", 1))),
      (error: { getStatus?: () => number; message: string }) => error.getStatus?.() === 402 && /Entitlement test plan allows 1 team members and you have 1/.test(error.message));
    await runAsSystem(() => prisma.$transaction((tx) => assertWithinLimit(tx, plain.organisationId, "customers", 10_000)));
    await runAsSystem(() => prisma.organisation.update({ where: { id: plain.organisationId }, data: { planId: null } }));
    assert.equal((await entitlementsFor(plain.organisationId))!.limits.users.source, "no_plan");
  });

  test("an unknown organisation has no entitlements", async () => {
    assert.equal(await entitlementsFor(randomUUID()), null);
  });
});
