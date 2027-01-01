// Subscription lifecycle (Sprint 5c): the trial plan setting, the 30-day trial on sign-up, and
// subscriptions moving on when their period ends.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { hashPassword } from "../src/modules/core/password.js";
import { expireDueSubscriptions, periodEndTransition, startSignupTrial, TRIAL_DAYS, TRIAL_PLAN_KEY } from "../src/modules/core/subscription-lifecycle.js";
import { subscriptionTerms } from "../src/modules/core/subscription-terms.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { cleanupTenants, createTenant, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
const IP_HEADER = "x-test-client-ip";
const TAG = `l${randomUUID().slice(0, 6)}`;

let app: INestApplication;
let baseUrl: string;
let lastOctet = 0;
const freshIp = () => `10.71.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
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

async function sellable(options: { status?: "ACTIVE" | "DRAFT"; placeholder?: boolean } = {}) {
  return runAsSystem(() => prisma.catalogueItem.create({ data: {
    kind: "PLAN", code: `${TAG}-${randomUUID().slice(0, 6)}`, name: "Trial test plan", status: options.status ?? "ACTIVE", placeholder: options.placeholder ?? false,
    versions: { create: { version: 1, status: "PUBLISHED", publishedAt: new Date(), contents: { moduleKeys: [], featureKeys: [], limits: {} } } },
  } }));
}

let superAdmin: Who;
let plan: { id: string };
let saved: unknown;

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  superAdmin = await adminWith({ superAdmin: true });
  plan = await sellable();
  // The trial plan is a platform-wide setting: keep it and put it back afterwards.
  saved = (await runAsSystem(() => prisma.platformSetting.findUnique({ where: { key: TRIAL_PLAN_KEY } })))?.value;
});

after(async () => {
  await app?.close();
  await runAsSystem(async () => {
    if (saved === undefined) await prisma.platformSetting.deleteMany({ where: { key: TRIAL_PLAN_KEY } });
    else await prisma.platformSetting.update({ where: { key: TRIAL_PLAN_KEY }, data: { value: saved as object } });
  });
  await cleanupTenants();
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" DISABLE TRIGGER zyva_catalogue_version_frozen`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueVersion" WHERE "itemId" IN (SELECT "id" FROM "CatalogueItem" WHERE "code" LIKE $1)`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`DELETE FROM "CatalogueItem" WHERE "code" LIKE $1`, `${TAG}-%`);
    await tx.$executeRawUnsafe(`ALTER TABLE "CatalogueVersion" ENABLE TRIGGER zyva_catalogue_version_frozen`);
  }));
  delete process.env.CLIENT_IP_HEADER;
  await prisma.$disconnect();
});

const signUp = async (label: string) => {
  const t = await createTenant(label);
  const id = await runAsSystem(() => prisma.$transaction((tx) => startSignupTrial(tx, t.organisationId, t.userId)));
  return { t, id };
};

describe("the trial plan setting", () => {
  test("only settings managers choose it, and only a sellable plan", async () => {
    const viewer = await adminWith({ permissions: ["tenants.view"] });
    assert.equal(await status(call(viewer, "PATCH", "/platform/settings", { trialPlanItemId: plan.id })), 403);
    for (const bad of [await sellable({ placeholder: true }), await sellable({ status: "DRAFT" })]) {
      assert.equal(await status(call(superAdmin, "PATCH", "/platform/settings", { trialPlanItemId: bad.id })), 400);
    }
    assert.equal(await status(call(superAdmin, "PATCH", "/platform/settings", { trialPlanItemId: "not-a-uuid" })), 400);
    const settings = ok(await call(superAdmin, "PATCH", "/platform/settings", { trialPlanItemId: plan.id }), "choose");
    assert.equal(settings.trial.plan.id, plan.id);
    assert.equal(settings.trial.days, TRIAL_DAYS);
    assert.ok(settings.trial.options.some((o: any) => o.id === plan.id));
    const audit = await runAsSystem(() => prisma.platformAuditLog.count({ where: { action: "platform.settings_updated", actorUserId: superAdmin.userId } }));
    assert.equal(audit, 1);
  });
});

describe("the trial on sign-up", () => {
  test("a new organisation gets 30 days of the trial plan, recorded as the system", async () => {
    await runAsSystem(() => prisma.platformSetting.upsert({ where: { key: TRIAL_PLAN_KEY }, create: { key: TRIAL_PLAN_KEY, value: { planItemId: plan.id } }, update: { value: { planItemId: plan.id } } }));
    const { t, id } = await signUp("Trial");
    assert.ok(id);
    const s = await runAsSystem(() => prisma.subscription.findUniqueOrThrow({ where: { id: id! }, include: { items: true, changes: true } }));
    assert.equal(s.status, "TRIALING");
    assert.equal((s.trialEndsAt!.getTime() - s.currentPeriodStart.getTime()) / 86_400_000, TRIAL_DAYS);
    assert.deepEqual(s.items.map((i) => [i.itemId, i.unitAmountPaise]), [[plan.id, 0]]);
    assert.equal(s.changes[0]!.actorUserId, null);
    assert.equal((await subscriptionTerms(t.organisationId)).state, "in_force");
  });

  test("no trial when none is chosen, or the chosen plan can no longer be sold", async () => {
    await runAsSystem(() => prisma.platformSetting.update({ where: { key: TRIAL_PLAN_KEY }, data: { value: { planItemId: null } } }));
    const none = await signUp("NoTrial");
    assert.equal(none.id, null);
    assert.equal((await subscriptionTerms(none.t.organisationId)).state, "none", "legacy rules, as before");
    const retired = await sellable();
    await runAsSystem(() => prisma.platformSetting.update({ where: { key: TRIAL_PLAN_KEY }, data: { value: { planItemId: retired.id } } }));
    await runAsSystem(() => prisma.catalogueItem.update({ where: { id: retired.id }, data: { status: "ARCHIVED" } }));
    assert.equal((await signUp("RetiredTrial")).id, null);
    const settings = ok(await call(superAdmin, "GET", "/platform/settings"), "settings");
    assert.equal(settings.trial.planItemId, retired.id);
    assert.equal(settings.trial.plan, null, "the console warns that no trials start");
  });
});

describe("when a period ends", () => {
  test("the rule for each kind of subscription", () => {
    const now = new Date("2027-03-10T12:00:00Z");
    const ended = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const t = (status: "TRIALING" | "ACTIVE" | "PAST_DUE", source: "TRIAL" | "COMPLIMENTARY" | "MANUAL" | "ONLINE", endedDaysAgo = 1, cancelAtPeriodEnd = false) =>
      periodEndTransition({ status, source, cancelAtPeriodEnd, currentPeriodEnd: ended(endedDaysAgo) }, now);
    assert.equal(t("TRIALING", "TRIAL")!.to, "EXPIRED");
    assert.equal(t("TRIALING", "TRIAL", 1, true)!.to, "CANCELLED");
    assert.equal(t("ACTIVE", "COMPLIMENTARY")!.to, "EXPIRED");
    assert.equal(t("ACTIVE", "MANUAL")!.to, "PAST_DUE");
    assert.equal(t("ACTIVE", "ONLINE")!.to, "PAST_DUE", "paid online: grace first");
    assert.equal(t("ACTIVE", "ONLINE", 1, true)!.to, "CANCELLED", "cancelled at period end: no grace");
    assert.equal(t("PAST_DUE", "ONLINE", 6), null, "still within the 7 days' grace");
    assert.equal(t("PAST_DUE", "ONLINE", 7)!.to, "EXPIRED", "grace over on the 7th day");
    assert.equal(t("PAST_DUE", "MANUAL", 8)!.to, "EXPIRED");
  });

  test("due subscriptions move once, with a system entry in the log; others are untouched", async () => {
    const make = async (label: string, data: { status: "TRIALING" | "ACTIVE"; source: "TRIAL" | "COMPLIMENTARY"; endInDays: number; cancelAtPeriodEnd?: boolean }) => {
      const t: Tenant = await createTenant(label);
      const start = new Date(Date.now() - 40 * 86_400_000);
      const end = new Date(Date.now() + data.endInDays * 86_400_000);
      const s = await runAsSystem(() => prisma.subscription.create({ data: { organisationId: t.organisationId, status: data.status, source: data.source, currentPeriodStart: start, currentPeriodEnd: end, trialEndsAt: data.source === "TRIAL" ? end : null, cancelAtPeriodEnd: data.cancelAtPeriodEnd ?? false } }));
      return { t, s };
    };
    const trial = await make("EndTrial", { status: "TRIALING", source: "TRIAL", endInDays: -1 });
    const comp = await make("EndComp", { status: "ACTIVE", source: "COMPLIMENTARY", endInDays: -1 });
    const scheduled = await make("EndScheduled", { status: "TRIALING", source: "TRIAL", endInDays: -1, cancelAtPeriodEnd: true });
    const running = await make("StillRunning", { status: "TRIALING", source: "TRIAL", endInDays: 3 });
    const only = [trial, comp, scheduled, running].map((x) => x.t.organisationId);

    const moved = await expireDueSubscriptions(new Date(), 200, only);
    assert.equal(moved.length, 3);
    const statusOf = async (id: string) => (await runAsSystem(() => prisma.subscription.findUniqueOrThrow({ where: { id } })));
    assert.equal((await statusOf(trial.s.id)).status, "EXPIRED");
    assert.ok((await statusOf(trial.s.id)).endedAt);
    assert.equal((await statusOf(comp.s.id)).status, "EXPIRED");
    assert.equal((await statusOf(scheduled.s.id)).status, "CANCELLED");
    assert.equal((await statusOf(running.s.id)).status, "TRIALING");
    const change = await runAsSystem(() => prisma.subscriptionChange.findFirstOrThrow({ where: { subscriptionId: trial.s.id } }));
    assert.deepEqual([change.fromStatus, change.toStatus, change.actorUserId, change.reason], ["TRIALING", "EXPIRED", null, "The free trial ended"]);

    assert.deepEqual(await expireDueSubscriptions(new Date(), 200, only), [], "running it again changes nothing");
    const [a, b] = await Promise.all([expireDueSubscriptions(new Date(Date.now() + 4 * 86_400_000), 200, only), expireDueSubscriptions(new Date(Date.now() + 4 * 86_400_000), 200, only)]);
    assert.equal(a.length + b.length, 1, "two workers at once move it only once");
    assert.equal(await runAsSystem(() => prisma.subscriptionChange.count({ where: { subscriptionId: running.s.id } })), 1);
  });

  test("a paid subscription keeps working for 7 days after its period, then lapses", async () => {
    const t = await createTenant("PaidGrace");
    const end = new Date(Date.now() - 86_400_000);
    const s = await runAsSystem(() => prisma.subscription.create({ data: { organisationId: t.organisationId, status: "ACTIVE", source: "ONLINE", interval: "MONTHLY", currentPeriodStart: new Date(end.getTime() - 30 * 86_400_000), currentPeriodEnd: end } }));
    const only = [t.organisationId];
    const day = (n: number) => new Date(end.getTime() + n * 86_400_000);
    const statusNow = async () => (await runAsSystem(() => prisma.subscription.findUniqueOrThrow({ where: { id: s.id } }))).status;

    assert.equal((await expireDueSubscriptions(day(1), 200, only)).length, 1);
    assert.equal(await statusNow(), "PAST_DUE");
    assert.equal((await subscriptionTerms(t.organisationId, day(6))).state, "in_force", "in grace: still working");
    assert.deepEqual(await expireDueSubscriptions(day(6), 200, only), [], "not picked up during grace");
    assert.equal(await statusNow(), "PAST_DUE");
    assert.equal((await subscriptionTerms(t.organisationId, day(7.1))).state, "lapsed", "grace over, even before the sweep runs");
    assert.equal((await expireDueSubscriptions(day(7.1), 200, only)).length, 1);
    assert.equal(await statusNow(), "EXPIRED");
  });
});
