// Template-first onboarding: the template engine, autosave and resume, transactional and idempotent
// provisioning, modules switching features on and off, workflow approval, permissions, and tenant
// isolation of the new tables.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant, runWithDbContext } from "@zyva/database";
import { createApp } from "../src/app.js";
import { forgetFeatureDefaults, forgetModuleCatalogue } from "../src/modules/core/features.js";
import { newToken } from "../src/modules/core/tokens.js";
import { OnboardingService } from "../src/modules/onboarding/onboarding.service.js";
import { checkSelection, featuresOffByModules, recommend, sizeForEmployees, type CatalogueModule, type SizeProfile } from "../src/modules/onboarding/recommend.js";
import { checkAgainstCatalogue, TemplateDefinition } from "../src/modules/onboarding/template-definition.js";
import { cleanupTenants, createMember, createTenant, trackOrganisation, trackUser, type Tenant } from "./fixtures.js";

let app: INestApplication;
let baseUrl: string;
let legacy: Tenant;

type Who = { cookie: string; userId: string; ip?: string };
// Each test person calls from their own address, so per-client rate limits (10/min on
// /onboarding/complete) apply to them separately, as they would to real people.
const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.88.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string; ip?: string } | null, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(who?.ip ? { [IP_HEADER]: who.ip } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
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

/** A verified, signed-in person who belongs to no organisation yet. */
async function signedInUser(label: string): Promise<Who> {
  const { token, tokenHash } = newToken();
  const email = `rls-test+${randomUUID()}@example.test`;
  const user = await runAsSystem(() => prisma.$transaction(async (tx) => {
    const created = await tx.user.create({ data: { email, emailNormalized: email, fullName: `${label} Founder`, passwordHash: "not-a-real-hash", emailVerifiedAt: new Date() } });
    await tx.session.create({ data: { userId: created.id, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
    return created;
  }));
  trackUser(user.id);
  return { userId: user.id, cookie: `zyva_session=${token}`, ip: freshIp() };
}

const clinicAnswers = (name: string) => ({
  industryKey: "healthcare",
  categoryKey: "healthcare_clinic",
  sizing: { employeeCount: 5, locationCount: 1, sizeOverride: "SMALL" },
  modules: ["communication", "appointments", "marketing", "reports", "workflows", "payments", "ai_agents"],
  workflows: ["new_enquiry_callback", "website_enquiry_priority", "interested_offer_slots"],
  aiAgents: ["enquiry_assistant", "followup_coach"],
  details: { name, phone: "+91 98450 12345", country: "IN", timezone: "Asia/Kolkata", addressLine: "12 MG Road", city: "Bengaluru", region: "Karnataka", postalCode: "560001" },
});

/** Saves answers and creates the organisation; returns the organisation id. */
async function onboard(who: Who, answers = clinicAnswers(`Test Clinic ${randomUUID().slice(0, 6)}`)) {
  const saved = ok(await call(who, "PUT", "/onboarding/session", { step: "review", data: answers }), "save");
  const done = ok(await call(who, "POST", "/onboarding/complete", { sessionId: saved.session.id, confirmed: true }), "complete");
  trackOrganisation(done.organisation.id);
  return { organisationId: done.organisation.id as string, sessionId: saved.session.id as string, done };
}

async function catalogueFromDb() {
  const [modules, sizes, version] = await Promise.all([
    prisma.platformModule.findMany({ orderBy: { position: "asc" } }),
    prisma.businessSizeProfile.findMany({ orderBy: { position: "asc" } }),
    prisma.businessTemplateVersion.findFirstOrThrow({ where: { status: "PUBLISHED", template: { key: "healthcare_clinic" } } }),
  ]);
  return {
    modules: modules as unknown as CatalogueModule[] & Array<{ featureKeys: string[] }>,
    sizes: sizes.map((s) => ({ ...s, recommendations: s.recommendations as SizeProfile["recommendations"] })) as SizeProfile[],
    clinic: TemplateDefinition.parse(version.definition),
  };
}

before(async () => {
  legacy = await createTenant("Legacy");
  process.env.NODE_ENV = "development";
  delete process.env.EMAIL_FROM;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  forgetFeatureDefaults(); forgetModuleCatalogue();
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await app?.close();
  delete process.env.CLIENT_IP_HEADER;
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("template engine", () => {
  test("the seeded templates are valid and consistent with the module catalogue", async () => {
    const versions = await prisma.businessTemplateVersion.findMany({ where: { status: "PUBLISHED" }, include: { template: { select: { key: true } } } });
    const modules = await prisma.platformModule.findMany();
    assert.deepEqual(versions.map((v) => v.template.key).sort(), ["general_business", "healthcare_clinic"]);
    for (const v of versions) assert.deepEqual(checkAgainstCatalogue(TemplateDefinition.parse(v.definition), modules), [], v.template.key);
  });

  test("employee counts map to the five sizes, and an override wins", async () => {
    const { sizes, modules, clinic } = await catalogueFromDb();
    assert.deepEqual([1, 10, 11, 50, 51, 250, 251, 1000, 1001, 50_000].map((n) => sizeForEmployees(n, sizes)),
      ["MICRO", "MICRO", "SMALL", "SMALL", "MEDIUM", "MEDIUM", "LARGE", "LARGE", "ENTERPRISE", "ENTERPRISE"]);
    const r = recommend(clinic, modules, sizes, { employeeCount: 5, locationCount: 1, sizeOverride: "SMALL" });
    assert.equal(r.size, "SMALL"); assert.equal(r.computedSize, "MICRO"); assert.equal(r.sizeOverridden, true);
  });

  test("business size changes the recommendation", async () => {
    const { sizes, modules, clinic } = await catalogueFromDb();
    const tier = (size: number, key: string) => recommend(clinic, modules, sizes, { employeeCount: size, locationCount: 1 }).modules.find((m) => m.key === key)?.tier;
    assert.equal(tier(4, "marketing"), "optional", "a micro clinic is not pushed into campaigns");
    assert.equal(tier(20, "marketing"), "recommended");
    assert.equal(tier(20, "integrations"), "optional");
    assert.equal(tier(120, "integrations"), "recommended", "medium clinics get API and webhooks recommended");
    const micro = recommend(clinic, modules, sizes, { employeeCount: 4, locationCount: 1 });
    const medium = recommend(clinic, modules, sizes, { employeeCount: 120, locationCount: 3 });
    assert.deepEqual(micro.roles.map((r) => r.key), ["front_desk"]);
    assert.deepEqual(medium.roles.map((r) => r.key), ["front_desk", "telecaller", "clinic_manager"]);
    assert.equal(micro.aiAgents.length, 1, "AI agent presets are capped by the size's capacity");
    assert.equal(micro.automationLevel, "basic"); assert.equal(medium.automationLevel, "advanced");
  });

  test("core modules are required, unbuilt modules are not available, and agents can never give clinical advice", async () => {
    const { sizes, modules, clinic } = await catalogueFromDb();
    const r = recommend(clinic, modules, sizes, { employeeCount: 20, locationCount: 1 });
    for (const key of ["crm", "leads", "pipeline", "followups", "tasks", "team"]) assert.equal(r.modules.find((m) => m.key === key)?.tier, "required", key);
    for (const key of ["payments", "support", "ai_agents"]) assert.equal(r.modules.find((m) => m.key === key)?.available, false, key);
    assert.ok(r.aiAgents.every((a) => a.forbidden.includes("clinical_advice") && a.forbidden.includes("send_without_approval") && !a.available));
  });

  test("a selection must include its dependencies; unbuilt modules are only requested", async () => {
    const { sizes, modules, clinic } = await catalogueFromDb();
    const r = recommend(clinic, modules, sizes, { employeeCount: 20, locationCount: 1 });
    assert.match(checkSelection(r, ["marketing"]).errors.join(), /Marketing Automation needs Customer Communication/);
    const s = checkSelection(r, ["communication", "marketing", "payments"]);
    assert.deepEqual(s.errors, []);
    assert.ok(s.enabled.includes("crm") && s.enabled.includes("marketing"), "required modules are always included");
    assert.deepEqual(s.requested, ["payments"]);
    assert.ok(s.disabled.includes("appointments"));
    assert.match(checkSelection(r, ["not_a_module"]).errors.join(), /not offered/);
  });

  test("modules decide governed features only", () => {
    const off = featuresOffByModules([{ key: "communication", featureKeys: ["messaging"] }, { key: "reports", featureKeys: ["reports", "aiInsights"] }, { key: "crm", featureKeys: [] }], new Set(["reports"]));
    assert.deepEqual([...off], ["messaging"]);
  });

  test("template definitions are checked strictly", async () => {
    const { clinic } = await catalogueFromDb();
    const bad = (patch: (d: any) => void) => { const d = structuredClone(clinic) as any; patch(d); return TemplateDefinition.safeParse(d).success; };
    assert.equal(bad(() => undefined), true);
    assert.equal(bad((d) => { d.aiAgents[0].requiresApproval = false; }), false, "an agent that drafts messages must need approval");
    assert.equal(bad((d) => { d.workflows[2].automation.conditions.toStageKey = "nowhere"; }), false, "workflow stages must exist");
    assert.equal(bad((d) => { d.roles[0].permissions = ["make.coffee"]; }), false, "unknown permissions are refused");
    assert.equal(bad((d) => { d.workflows[0].automation.actions = [{ type: "ASSIGN_ROUND_ROBIN", userIds: [] }]; }), false, "presets cannot name people");
  });

  test("published template versions cannot be changed or deleted", async () => {
    const version = await prisma.businessTemplateVersion.findFirstOrThrow({ where: { status: "PUBLISHED" } });
    await assert.rejects(runAsSystem(() => prisma.businessTemplateVersion.update({ where: { id: version.id }, data: { definition: {} } })), /cannot be changed/);
    await assert.rejects(runAsSystem(() => prisma.businessTemplateVersion.delete({ where: { id: version.id } })), /cannot be deleted/);
    await assert.rejects(runWithDbContext({}, () => prisma.industry.create({ data: { key: `x_${randomUUID().slice(0, 8)}`, name: "Planted" } })), /row-level security/, "only the system context writes the catalogue");
  });
});

describe("wizard: catalogue, autosave and resume", () => {
  test("the catalogue needs a session and lists every industry, with the clinic template tailored", async () => {
    assert.equal((await call(null, "GET", "/onboarding/catalog")).status, 401);
    const who = await signedInUser("Catalogue");
    const catalogue = ok(await call(who, "GET", "/onboarding/catalog"), "catalog");
    assert.equal(catalogue.industries.length, 10);
    assert.equal(catalogue.sizes.length, 5);
    assert.equal(catalogue.modules.length, 15);
    const healthcare = catalogue.industries.find((i: any) => i.key === "healthcare");
    assert.deepEqual(healthcare.categories.find((c: any) => c.key === "healthcare_clinic").template, { key: "healthcare_clinic", name: "Clinic", tailored: true });
    // Admins can link categories to templates, so compare with what's stored rather than assuming the seed.
    const linked = await runAsSystem(() => prisma.businessCategory.findMany({ where: { industry: { key: "healthcare" }, active: true }, select: { key: true, template: { select: { key: true, active: true } } } }));
    for (const stored of linked) {
      const shown = healthcare.categories.find((c: any) => c.key === stored.key).template;
      if (stored.template?.active) assert.deepEqual([shown.key, shown.tailored], [stored.template.key, true], stored.key);
      else assert.deepEqual([shown.key, shown.tailored], ["general_business", false], `${stored.key} falls back to the default`);
    }
    assert.ok(linked.some((c) => !c.template), "at least one category uses the default template");
  });

  test("answers are saved as the user goes and come back on the next visit; only to their owner", async () => {
    const who = await signedInUser("Resume");
    assert.equal(ok(await call(who, "GET", "/onboarding/session"), "empty").session, null);
    const first = ok(await call(who, "PUT", "/onboarding/session", { step: "category", data: { industryKey: "education" } }), "save 1");
    const second = ok(await call(who, "PUT", "/onboarding/session", { step: "size", data: { industryKey: "education", categoryKey: "education_school", sizing: { employeeCount: 40 } } }), "save 2");
    assert.equal(first.session.id, second.session.id, "one session per user in progress");
    const resumed = ok(await call(who, "GET", "/onboarding/session"), "resume").session;
    assert.equal(resumed.step, "size");
    assert.equal(resumed.data.categoryKey, "education_school");
    const someoneElse = await signedInUser("Other");
    assert.equal(ok(await call(someoneElse, "GET", "/onboarding/session"), "other").session, null);
    const leaked = await runWithDbContext({ userId: someoneElse.userId }, () => prisma.onboardingSession.findMany({ where: { userId: who.userId } }));
    assert.equal(leaked.length, 0, "row-level security hides other people's sessions");
  });

  test("autosave refuses a category from another industry and unknown fields", async () => {
    const who = await signedInUser("Mismatch");
    assert.equal((await call(who, "PUT", "/onboarding/session", { step: "category", data: { industryKey: "education", categoryKey: "healthcare_clinic" } })).status, 400);
    assert.equal((await call(who, "PUT", "/onboarding/session", { step: "category", data: { industryKey: "education", planPrice: 0 } })).status, 400);
  });

  test("the recommendation endpoint gives the clinic configuration", async () => {
    const who = await signedInUser("Recommend");
    const r = ok(await call(who, "POST", "/onboarding/recommendation", { categoryKey: "healthcare_clinic", sizing: { employeeCount: 5, locationCount: 1, sizeOverride: "SMALL" } }), "recommend");
    assert.equal(r.template.key, "healthcare_clinic");
    const recommended = r.recommendation.modules.filter((m: any) => m.tier !== "optional").map((m: any) => m.key);
    for (const key of ["leads", "communication", "followups", "pipeline", "appointments", "marketing", "tasks", "payments", "support", "reports", "ai_agents", "workflows"]) assert.ok(recommended.includes(key), key);
  });
});

describe("provisioning", () => {
  let founder: Who;
  let clinic: { organisationId: string; sessionId: string };

  before(async () => {
    founder = await signedInUser("Founder");
    clinic = await onboard(founder);
  });

  test("creates the organisation with everything the template and the owner chose", async () => {
    const id = clinic.organisationId;
    const data = await runForTenant(id, () => Promise.all([
      prisma.membership.findMany({ where: { organisationId: id } }),
      prisma.organisationProfile.findUniqueOrThrow({ where: { organisationId: id } }),
      prisma.organisationModule.findMany({ where: { organisationId: id } }),
      prisma.leadStage.findMany({ where: { organisationId: id }, orderBy: { position: "asc" } }),
      prisma.role.findMany({ where: { organisationId: id } }),
      prisma.automationRule.findMany({ where: { organisationId: id } }),
      prisma.organisationWorkflow.findMany({ where: { organisationId: id } }),
      prisma.auditLog.findMany({ where: { organisationId: id, action: "organisation.created_from_template" } }),
      prisma.branch.count({ where: { organisationId: id } }),
    ]));
    const [members, profile, modules, stages, roles, rules, workflows, audit, branches] = data;
    assert.deepEqual(members.map((m) => [m.userId, m.role]), [[founder.userId, "OWNER"]]);
    assert.equal(branches, 1);
    assert.equal(profile.categoryKey, "healthcare_clinic"); assert.equal(profile.businessSize, "SMALL"); assert.equal(profile.sizeOverridden, true);
    assert.equal(profile.city, "Bengaluru");
    assert.equal((profile.configuration as any).template.key, "healthcare_clinic");
    const status = Object.fromEntries(modules.map((m) => [m.moduleKey, m.status]));
    assert.equal(status.communication, "ENABLED"); assert.equal(status.workflows, "ENABLED");
    assert.equal(status.payments, "REQUESTED"); assert.equal(status.ai_agents, "REQUESTED");
    assert.equal(status.integrations, "DISABLED");
    assert.deepEqual(stages.map((s) => s.name), ["New enquiry", "Contacted", "Interested", "Appointment booked", "Visited", "Lost"]);
    assert.deepEqual(roles.map((r) => r.name).sort(), ["Clinic manager", "Front desk", "Tele-caller"]);
    assert.equal(rules.length, 3); assert.ok(rules.every((r) => !r.active), "workflow rules start switched off");
    const interested = stages.find((s) => s.key === "interested")!;
    assert.equal((rules.find((r) => r.name.startsWith("Offer"))!.conditions as any).toStageId, interested.id, "stage keys are resolved to the new pipeline");
    assert.deepEqual(workflows.filter((w) => w.kind === "AUTOMATION").map((w) => w.status), ["PENDING_APPROVAL", "PENDING_APPROVAL", "PENDING_APPROVAL"]);
    assert.deepEqual(workflows.filter((w) => w.kind === "AI_AGENT").map((w) => w.status), ["UNAVAILABLE", "UNAVAILABLE"]);
    assert.equal(audit.length, 1);
    const session = await runAsSystem(() => prisma.onboardingSession.findUniqueOrThrow({ where: { id: clinic.sessionId } }));
    assert.equal(session.status, "COMPLETED"); assert.equal(session.resultOrganisationId, id);
  });

  test("repeating the request returns the same organisation, also when requests race", async () => {
    const again = ok(await call(founder, "POST", "/onboarding/complete", { sessionId: clinic.sessionId, confirmed: true }), "repeat");
    assert.equal(again.organisation.id, clinic.organisationId); assert.equal(again.alreadyCreated, true);

    const racer = await signedInUser("Racer");
    const saved = ok(await call(racer, "PUT", "/onboarding/session", { step: "review", data: clinicAnswers("Race Clinic") }), "save");
    const results = await Promise.all([1, 2, 3].map(() => call(racer, "POST", "/onboarding/complete", { sessionId: saved.session.id, confirmed: true })));
    const ids = new Set(results.map((r) => ok(r, "race").organisation.id));
    ids.forEach(trackOrganisation);
    assert.equal(ids.size, 1, "one organisation, whatever the number of requests");
    const owned = await runWithDbContext({ userId: racer.userId }, () => prisma.membership.count({ where: { userId: racer.userId, role: "OWNER" } }));
    assert.equal(owned, 1);
  });

  test("a failure while provisioning leaves nothing behind, and the user can retry", async () => {
    const who = await signedInUser("Retry");
    const saved = ok(await call(who, "PUT", "/onboarding/session", { step: "review", data: clinicAnswers("Retry Clinic") }), "save");
    const service = app.get(OnboardingService) as any;
    const original = service.provision;
    service.provision = async function (tx: any, p: any) { await original.call(this, tx, p); throw new Error("simulated failure after every write"); };
    try {
      assert.equal((await call(who, "POST", "/onboarding/complete", { sessionId: saved.session.id, confirmed: true })).status, 500);
    } finally { service.provision = original; }
    const owned = await runWithDbContext({ userId: who.userId }, () => prisma.membership.count({ where: { userId: who.userId } }));
    assert.equal(owned, 0, "the transaction rolled back");
    assert.equal(ok(await call(who, "GET", "/onboarding/session"), "still open").session.id, saved.session.id);
    const retried = ok(await call(who, "POST", "/onboarding/complete", { sessionId: saved.session.id, confirmed: true }), "retry");
    trackOrganisation(retried.organisation.id);
    assert.equal(retried.alreadyCreated, false);
  });

  test("the summary must be confirmed, the answers complete and the selection valid", async () => {
    const who = await signedInUser("Validation");
    const partial = ok(await call(who, "PUT", "/onboarding/session", { step: "size", data: { industryKey: "healthcare", categoryKey: "healthcare_clinic" } }), "save");
    assert.equal((await call(who, "POST", "/onboarding/complete", { sessionId: partial.session.id })).status, 400, "confirmation required");
    assert.equal((await call(who, "POST", "/onboarding/complete", { sessionId: partial.session.id, confirmed: true })).status, 400, "incomplete answers");
    const bad = { ...clinicAnswers("Bad Clinic"), modules: ["marketing"] };
    ok(await call(who, "PUT", "/onboarding/session", { step: "review", data: bad }), "save bad");
    const refused = await call(who, "POST", "/onboarding/complete", { sessionId: partial.session.id, confirmed: true });
    assert.equal(refused.status, 400); assert.match(refused.body.message, /needs Customer Communication/);
    const stranger = await signedInUser("Stranger");
    assert.equal((await call(stranger, "POST", "/onboarding/complete", { sessionId: partial.session.id, confirmed: true })).status, 404, "another user's session");
  });

  test("closing sign-ups also closes self-service organisations", async () => {
    const who = await signedInUser("Closed");
    const saved = ok(await call(who, "PUT", "/onboarding/session", { step: "review", data: clinicAnswers("Closed Clinic") }), "save");
    await runAsSystem(() => prisma.platformSetting.upsert({ where: { key: "registration.open" }, create: { key: "registration.open", value: false }, update: { value: false } }));
    try {
      assert.equal((await call(who, "POST", "/onboarding/complete", { sessionId: saved.session.id, confirmed: true })).status, 403);
    } finally {
      await runAsSystem(() => prisma.platformSetting.delete({ where: { key: "registration.open" } }));
    }
  });

  test("other industries use the default template", async () => {
    const who = await signedInUser("School");
    const school = await onboard(who, { ...clinicAnswers("Test School"), industryKey: "education", categoryKey: "education_school", modules: ["communication", "reports", "workflows"], workflows: ["new_enquiry_callback"], aiAgents: [] });
    const profile = await runForTenant(school.organisationId, () => prisma.organisationProfile.findUniqueOrThrow({ where: { organisationId: school.organisationId }, include: { template: true } }));
    assert.equal(profile.template.key, "general_business");
    const stages = await runForTenant(school.organisationId, () => prisma.leadStage.findMany({ where: { organisationId: school.organisationId }, orderBy: { position: "asc" } }));
    assert.equal(stages[0]!.name, "New Lead");
  });
});

describe("modules in the workspace", () => {
  let owner: Who & { organisationId: string };
  const org = (path = "") => `/organisations/${owner.organisationId}${path}`;

  before(async () => {
    const who = await signedInUser("Modules");
    const { organisationId } = await onboard(who);
    owner = { ...who, organisationId };
  });

  test("a module that is off switches its features off on the server", async () => {
    ok(await call(owner, "GET", org("/messaging/templates")), "messaging on");
    ok(await call(owner, "PATCH", org("/workspace/modules/marketing"), { enabled: false }), "marketing off");
    ok(await call(owner, "PATCH", org("/workspace/modules/communication"), { enabled: false }), "communication off");
    assert.equal((await call(owner, "GET", org("/messaging/templates"))).status, 403);
    assert.equal((await call(owner, "GET", org("/campaigns"))).status, 403);
    ok(await call(owner, "PATCH", org("/workspace/modules/communication"), { enabled: true }), "communication on");
    ok(await call(owner, "GET", org("/messaging/templates")), "messaging back");
  });

  test("dependencies are checked both ways, and core modules stay on", async () => {
    ok(await call(owner, "PATCH", org("/workspace/modules/marketing"), { enabled: true }), "marketing on");
    const off = await call(owner, "PATCH", org("/workspace/modules/communication"), { enabled: false });
    assert.equal(off.status, 400); assert.match(off.body.message, /Switch off Marketing Automation first/);
    ok(await call(owner, "PATCH", org("/workspace/modules/marketing"), { enabled: false }), "marketing off");
    ok(await call(owner, "PATCH", org("/workspace/modules/communication"), { enabled: false }), "communication off");
    const on = await call(owner, "PATCH", org("/workspace/modules/marketing"), { enabled: true });
    assert.equal(on.status, 400); assert.match(on.body.message, /Switch on Customer Communication first/);
    assert.equal((await call(owner, "PATCH", org("/workspace/modules/crm"), { enabled: false })).status, 400);
    const support = ok(await call(owner, "PATCH", org("/workspace/modules/payments"), { enabled: true }), "request payments");
    assert.equal(support.status, "REQUESTED", "modules not built yet can only be requested");
    ok(await call(owner, "PATCH", org("/workspace/modules/communication"), { enabled: true }), "restore");
  });

  test("approving a workflow starts its rule; switching Workflow Automation off stops every rule", async () => {
    const overview = ok(await call(owner, "GET", org("/workspace")), "overview");
    assert.equal(overview.templated, true);
    const callback = overview.workflows.find((w: any) => w.presetKey === "new_enquiry_callback");
    ok(await call(owner, "POST", org(`/workspace/workflows/${callback.id}/approve`)), "approve");
    const agent = overview.workflows.find((w: any) => w.kind === "AI_AGENT");
    assert.equal((await call(owner, "POST", org(`/workspace/workflows/${agent.id}/approve`))).status, 409, "AI agents cannot be switched on");

    const tasksFor = async (phone: string) => {
      const created = ok(await call(owner, "POST", org("/leads/quick"), { fullName: "Asha Rao", phone, source: "Walk-in" }), "lead");
      return runForTenant(owner.organisationId, () => prisma.followUpTask.count({ where: { organisationId: owner.organisationId, leadId: created.lead.id } }));
    };
    assert.equal(await tasksFor("+919845000001"), 1, "the approved rule created a follow-up");
    ok(await call(owner, "PATCH", org("/workspace/modules/workflows"), { enabled: false }), "workflows off");
    assert.equal(await tasksFor("+919845000002"), 0, "rules do not run while the module is off");
    ok(await call(owner, "PATCH", org("/workspace/modules/workflows"), { enabled: true }), "workflows on");
  });

  test("only people with settings.manage can change modules or approve workflows", async () => {
    const tenant = { label: "Modules", organisationId: owner.organisationId, userId: owner.userId, branchId: "", cookie: owner.cookie };
    const staff = { ...await createMember(tenant, "SALES_MANAGER"), ip: freshIp() };
    ok(await call(staff, "GET", org("/workspace")), "staff can read");
    assert.equal((await call(staff, "PATCH", org("/workspace/modules/appointments"), { enabled: false })).status, 403);
    const workflow = ok(await call(owner, "GET", org("/workspace")), "overview").workflows.find((w: any) => w.status === "PENDING_APPROVAL");
    assert.equal((await call(staff, "POST", org(`/workspace/workflows/${workflow.id}/approve`))).status, 403);
  });

  test("another organisation cannot read or change this one's configuration", async () => {
    const outsider = await createTenant("Outsider");
    assert.equal((await call(outsider, "GET", org("/workspace"))).status, 403);
    assert.equal((await call(outsider, "PATCH", org("/workspace/modules/appointments"), { enabled: false })).status, 403);
    const seen = await runForTenant(outsider.organisationId, () => Promise.all([
      prisma.organisationModule.count({ where: { organisationId: owner.organisationId } }),
      prisma.organisationProfile.count({ where: { organisationId: owner.organisationId } }),
      prisma.organisationWorkflow.count({ where: { organisationId: owner.organisationId } }),
    ]));
    assert.deepEqual(seen, [0, 0, 0]);
  });

  test("organisations created before templates keep every feature and cannot switch modules", async () => {
    const overview = ok(await call(legacy, "GET", `/organisations/${legacy.organisationId}/workspace`), "legacy overview");
    assert.equal(overview.templated, false);
    ok(await call(legacy, "GET", `/organisations/${legacy.organisationId}/messaging/templates`), "messaging still on");
    ok(await call(legacy, "GET", `/organisations/${legacy.organisationId}/reports/summary`), "reports still on");
    assert.equal((await call(legacy, "PATCH", `/organisations/${legacy.organisationId}/workspace/modules/communication`, { enabled: false })).status, 409);
  });
});
