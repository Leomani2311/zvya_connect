// Template administration in the admin console: permission, the industry directory, business sizes,
// the module catalogue, and template versions (draft, edit, preview, publish), including that
// publishing a new version never changes organisations created from an earlier one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { forgetFeatureDefaults, forgetModuleCatalogue } from "../src/modules/core/features.js";
import { hashPassword } from "../src/modules/core/password.js";
import { newToken } from "../src/modules/core/tokens.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { cleanupTenants, createTenant, trackOrganisation, trackPlatformRole, trackUser } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
const IP_HEADER = "x-test-client-ip";
const tag = randomUUID().replace(/-/g, "").slice(0, 8);
const KEY = { industry: `zt_ind_${tag}`, category: `zt_cat_${tag}`, template: `zt_tpl_${tag}` };

let app: INestApplication;
let baseUrl: string;
let lastOctet = 0;
const freshIp = () => `10.66.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;

type Who = { cookie: string; ip?: string } | null;
type Result = { status: number; body: any; text: string; cookies: string[] };
async function call(who: Who, method: string, path: string, body?: unknown, ip?: string): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), [IP_HEADER]: ip ?? who?.ip ?? "10.66.255.1" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text, cookies: response.headers.getSetCookie() };
}
function ok(result: Result, what: string) {
  assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
  return result.body;
}

async function adminWith(options: { superAdmin: boolean; permissions?: string[] }) {
  const email = `rls-test+${randomUUID()}@${DOMAIN}`;
  const secret = newTotpSecret();
  const passwordHash = await hashPassword(PASSWORD);
  const user = await runAsSystem(() => prisma.user.create({ data: {
    email, emailNormalized: email, fullName: "Template Admin", passwordHash, emailVerifiedAt: new Date(),
    mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaEnabledAt: new Date(),
  } }));
  trackUser(user.id);
  let roleId: string | null = null;
  if (options.permissions) {
    const role = await runAsSystem(() => prisma.platformRole.create({ data: { name: `Test role ${randomUUID().slice(0, 6)}`, permissions: options.permissions! } }));
    trackPlatformRole(role.id); roleId = role.id;
  }
  await runAsSystem(() => prisma.platformAdmin.create({ data: { userId: user.id, superAdmin: options.superAdmin, roleId } }));
  const ip = freshIp();
  const first = ok(await call(null, "POST", "/platform/auth/login", { email, password: PASSWORD }, ip), "admin login");
  const second = await call(null, "POST", "/platform/auth/mfa/verify", { mfaToken: first.mfaToken, code: hotp(base32Decode(secret), currentStep()) }, ip);
  ok(second, "admin mfa");
  return { cookie: second.cookies.find((c) => c.startsWith("zyva_admin_session="))!.split(";")[0]!, ip, userId: user.id };
}

/** A verified, signed-in person with no organisation, for onboarding. */
async function founder() {
  const { token, tokenHash } = newToken();
  const email = `rls-test+${randomUUID()}@example.test`;
  const user = await runAsSystem(() => prisma.$transaction(async (tx) => {
    const created = await tx.user.create({ data: { email, emailNormalized: email, fullName: "Template Founder", passwordHash: "not-a-real-hash", emailVerifiedAt: new Date() } });
    await tx.session.create({ data: { userId: created.id, tokenHash, expiresAt: new Date(Date.now() + 3_600_000) } });
    return created;
  }));
  trackUser(user.id);
  return { cookie: `zyva_session=${token}`, ip: freshIp(), userId: user.id };
}

let admin: Awaited<ReturnType<typeof adminWith>>;
const v = (n: number, rest = "") => `/platform/templates/${KEY.template}/versions/${n}${rest}`;

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  forgetFeatureDefaults(); forgetModuleCatalogue();
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  admin = await adminWith({ superAdmin: true });
});

after(async () => {
  await app?.close();
  await cleanupTenants();
  // The test catalogue rows. Published versions are frozen; the tests' role owns the table and lifts that here only.
  await runAsSystem(() => prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "BusinessTemplateVersion" DISABLE TRIGGER zyva_template_version_frozen`);
    await tx.$executeRawUnsafe(`DELETE FROM "BusinessCategory" WHERE "key" LIKE 'zt\\_%'`);
    await tx.$executeRawUnsafe(`DELETE FROM "BusinessTemplateVersion" WHERE "templateId" IN (SELECT "id" FROM "BusinessTemplate" WHERE "key" LIKE 'zt\\_%')`);
    await tx.$executeRawUnsafe(`DELETE FROM "BusinessTemplate" WHERE "key" LIKE 'zt\\_%'`);
    await tx.$executeRawUnsafe(`DELETE FROM "Industry" WHERE "key" LIKE 'zt\\_%'`);
    await tx.$executeRawUnsafe(`ALTER TABLE "BusinessTemplateVersion" ENABLE TRIGGER zyva_template_version_frozen`);
  }));
  delete process.env.CLIENT_IP_HEADER;
  await prisma.$disconnect();
});

describe("admin console session", () => {
  test("every console page can ask who is signed in, beyond the sign-in rate limit", async () => {
    const results = await Promise.all(Array.from({ length: 25 }, () => call(admin, "GET", "/platform/auth/me")));
    assert.deepEqual([...new Set(results.map((r) => r.status))], [200]);
  });
});

describe("template administration", () => {
  test("needs the templates.manage permission", async () => {
    const auditor = await adminWith({ superAdmin: false, permissions: ["tenants.view", "audit.view"] });
    assert.equal((await call(auditor, "GET", "/platform/catalog")).status, 403);
    assert.equal((await call(auditor, "POST", "/platform/templates", { key: `zt_x_${tag}`, name: "Nope" })).status, 403);
    const editor = await adminWith({ superAdmin: false, permissions: ["templates.manage"] });
    const catalog = ok(await call(editor, "GET", "/platform/catalog"), "catalog");
    assert.equal(catalog.sizes.length, 5);
    assert.equal(catalog.modules.length, 15);
    assert.ok(catalog.templates.some((t: any) => t.key === "healthcare_clinic" && t.versions.some((x: any) => x.status === "PUBLISHED")));
    const worker = await createTenant("TemplatesWorkspace");
    assert.equal((await call(worker, "GET", "/platform/catalog")).status, 401, "a workspace session does not open admin routes");
  });

  test("drafts are edited and previewed, checked, and only then published; published versions are frozen", async () => {
    ok(await call(admin, "PUT", `/platform/catalog/industries/${KEY.industry}`, { name: "Test Wellness", icon: "HeartPulse" }), "industry");
    const created = ok(await call(admin, "POST", "/platform/templates", { key: KEY.template, name: "Test Spa", basedOn: "healthcare_clinic", industryKey: KEY.industry }), "create template");
    assert.equal(created.key, KEY.template);
    const draft = ok(await call(admin, "GET", v(1)), "read draft");
    assert.equal(draft.status, "DRAFT"); assert.deepEqual(draft.problems, []);

    const definition = structuredClone(draft.definition);
    definition.settings.pipelineStages[0].name = "New booking request";
    assert.equal((await call(admin, "PUT", v(1), { definition: { ...definition, modules: "all" } })).status, 400, "the shape is checked");
    const withProblem = ok(await call(admin, "PUT", v(1), { definition: { ...definition, modules: { ...definition.modules, optional: [...definition.modules.optional, "teleportation"] } } }), "save with a problem");
    assert.match(withProblem.problems.join(), /Unknown module "teleportation"/);
    const refused = await call(admin, "POST", v(1, "/publish"));
    assert.equal(refused.status, 400); assert.match(refused.body.message, /teleportation/);
    assert.deepEqual(ok(await call(admin, "PUT", v(1), { definition, notes: "Spa stages" }), "fix").problems, []);

    const preview = ok(await call(admin, "POST", v(1, "/preview"), { employeeCount: 4, locationCount: 1 }), "preview");
    assert.equal(preview.size, "MICRO");
    assert.equal(preview.settings.pipelineStages[0].name, "New booking request");

    const published = ok(await call(admin, "POST", v(1, "/publish")), "publish");
    assert.equal(published.status, "PUBLISHED"); assert.equal(published.replaced, null);
    assert.equal((await call(admin, "PUT", v(1), { definition })).status, 409);
    assert.equal((await call(admin, "DELETE", v(1))).status, 409);
    assert.equal((await call(admin, "POST", v(1, "/publish"))).status, 409);
    const audit = await runAsSystem(() => prisma.platformAuditLog.findMany({ where: { actorUserId: admin.userId, action: { startsWith: "platform.template" } }, select: { action: true } }));
    for (const action of ["platform.template_created", "platform.template_version_updated", "platform.template_published"]) assert.ok(audit.some((a) => a.action === action), action);
  });

  test("a new version reaches new organisations only; existing organisations keep their copy", async () => {
    ok(await call(admin, "PUT", `/platform/catalog/categories/${KEY.category}`, { industryKey: KEY.industry, name: "Day spa", templateKey: KEY.template }), "category");
    const person = await founder();
    const answers = {
      industryKey: KEY.industry, categoryKey: KEY.category, sizing: { employeeCount: 4, locationCount: 1 },
      modules: ["communication", "reports"], workflows: [], aiAgents: [],
      details: { name: "Test Day Spa", country: "IN", timezone: "Asia/Kolkata" },
    };
    const saved = ok(await call(person, "PUT", "/onboarding/session", { step: "review", data: answers }), "save");
    const done = ok(await call(person, "POST", "/onboarding/complete", { sessionId: saved.session.id, confirmed: true }), "complete");
    const organisationId = done.organisation.id as string;
    trackOrganisation(organisationId);
    const before = await runForTenant(organisationId, () => prisma.organisationProfile.findUniqueOrThrow({ where: { organisationId }, include: { templateVersion: { select: { version: true } } } }));
    assert.equal(before.templateVersion.version, 1);

    const next = ok(await call(admin, "POST", `/platform/templates/${KEY.template}/versions`, {}), "new draft");
    assert.equal(next.version, 2); assert.equal(next.status, "DRAFT");
    const definition = ok(await call(admin, "GET", v(2)), "read v2").definition;
    definition.settings.pipelineStages[0].name = "Enquiry received";
    ok(await call(admin, "PUT", v(2), { definition }), "edit v2");
    assert.equal(ok(await call(admin, "POST", v(2, "/publish")), "publish v2").replaced, 1);

    const catalog = ok(await call(admin, "GET", "/platform/catalog"), "catalog");
    const ours = catalog.templates.find((t: any) => t.key === KEY.template);
    assert.deepEqual(ours.versions.map((x: any) => [x.version, x.status, x.organisations]), [[2, "PUBLISHED", 0], [1, "RETIRED", 1]]);

    const after = await runForTenant(organisationId, () => prisma.organisationProfile.findUniqueOrThrow({ where: { organisationId }, include: { templateVersion: { select: { version: true } } } }));
    assert.equal(after.templateVersion.version, 1, "the organisation still points at the version it was created from");
    assert.deepEqual(after.configuration, before.configuration, "its configuration copy is untouched");
    const stages = await runForTenant(organisationId, () => prisma.leadStage.findMany({ where: { organisationId }, orderBy: { position: "asc" } }));
    assert.equal(stages[0]!.name, "New booking request");

    const recommendation = ok(await call(person, "POST", "/onboarding/recommendation", { categoryKey: KEY.category, sizing: { employeeCount: 4, locationCount: 1 } }), "recommend");
    assert.equal(recommendation.template.version, 2);
    assert.equal(recommendation.recommendation.settings.pipelineStages[0].name, "Enquiry received");

    // Switching the template off sends its business types back to the default template.
    ok(await call(admin, "PATCH", `/platform/templates/${KEY.template}`, { active: false }), "switch off");
    const fallback = ok(await call(person, "POST", "/onboarding/recommendation", { categoryKey: KEY.category, sizing: { employeeCount: 4, locationCount: 1 } }), "fallback");
    assert.equal(fallback.template.key, "general_business");
    ok(await call(admin, "PATCH", `/platform/templates/${KEY.template}`, { active: true }), "switch on");
  });

  test("the default template must exist, stay on, and have a published version", async () => {
    assert.equal((await call(admin, "PATCH", "/platform/templates/general_business", { active: false })).status, 400);
    const empty = `zt_new_${tag}`;
    ok(await call(admin, "POST", "/platform/templates", { key: empty, name: "Test Draft Only" }), "draft-only template");
    assert.equal((await call(admin, "PATCH", `/platform/templates/${empty}`, { isDefault: true })).status, 400, "no published version yet");
    assert.equal((await call(admin, "PUT", `/platform/catalog/categories/${KEY.category}`, { industryKey: KEY.industry, name: "Day spa", templateKey: empty })).status, 400, "categories need a published template");
    ok(await call(admin, "DELETE", `/platform/templates/${empty}/versions/1`), "delete a draft");
  });

  test("business sizes stay contiguous", async () => {
    const bad = await call(admin, "PATCH", "/platform/catalog/sizes/SMALL", { minEmployees: 15 });
    assert.equal(bad.status, 400); assert.match(bad.body.message, /must start right after/);
    assert.equal((await call(admin, "PATCH", "/platform/catalog/sizes/ENTERPRISE", { maxEmployees: 5000 })).status, 400);
    ok(await call(admin, "PATCH", "/platform/catalog/sizes/MICRO", { label: "Micro (test)" }), "relabel");
    ok(await call(admin, "PATCH", "/platform/catalog/sizes/MICRO", { label: "Micro" }), "restore");
  });

  test("module rules: core modules stay available, and a module others need cannot be retired", async () => {
    assert.equal((await call(admin, "PATCH", "/platform/catalog/modules/crm", { availability: "COMING_SOON" })).status, 400);
    const retire = await call(admin, "PATCH", "/platform/catalog/modules/communication", { availability: "RETIRED" });
    assert.equal(retire.status, 400); assert.match(retire.body.message, /Marketing Automation/);
    const original = (await prisma.platformModule.findUniqueOrThrow({ where: { key: "support" } })).description;
    ok(await call(admin, "PATCH", "/platform/catalog/modules/support", { description: "A shared inbox (test)" }), "edit");
    ok(await call(admin, "PATCH", "/platform/catalog/modules/support", { description: original }), "restore");
    assert.equal((await call(admin, "PATCH", "/platform/catalog/modules/support", { featureKeys: ["messaging"] })).status, 400, "feature switches change only with a migration");
  });
});
