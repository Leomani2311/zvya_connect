// API-level tenant isolation (MVP acceptance criterion 1): a user of organisation B cannot read,
// change, export, reference or infer organisation A's records through any route.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createTenant, trackOrganisation, trackUser, type Tenant } from "./fixtures.js";

let app: INestApplication;
let baseUrl: string;
let a: Tenant;
let b: Tenant;
/** Organisation A's records, created through the API. */
const secret = { name: "Alpha Secret Patient", phone: "+91 98765 01234", email: "alpha.secret@example.test" };
const ids = { customer: "", lead: "", task: "", appointment: "", stage: "" };
let stageB: string;
let customerB: string;

type Result = { status: number; body: any; text: string };
async function call(tenant: Tenant | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(tenant ? { cookie: tenant.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown = undefined;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}
const org = (tenant: Tenant, path = "") => `/organisations/${tenant.organisationId}${path}`;
function expectCreated(result: Result, what: string) {
  assert.ok(result.status === 200 || result.status === 201, `${what}: ${result.status} ${result.text}`);
  return result.body;
}
/** Nothing of organisation A may appear anywhere in the response. */
function assertNoLeak(result: Result, where: string) {
  for (const value of [ids.customer, ids.lead, ids.task, ids.appointment, a.organisationId, a.userId, secret.name, secret.email, "98765 01234", "919876501234"]) {
    assert.ok(!result.text.includes(value), `${where} exposed organisation A data (${value})`);
  }
}

before(async () => {
  [a, b] = await Promise.all([createTenant("Alpha"), createTenant("Beta")]);
  // Sign-up without an email provider auto-verifies only in development.
  process.env.NODE_ENV = "development";
  delete process.env.EMAIL_FROM;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;

  ids.stage = expectCreated(await call(a, "GET", org(a, "/stages")), "stages A")[0].id;
  stageB = expectCreated(await call(b, "GET", org(b, "/stages")), "stages B")[0].id;
  ids.customer = expectCreated(await call(a, "POST", org(a, "/customers"), { fullName: secret.name, phone: secret.phone, email: secret.email }), "customer A").id;
  ids.lead = expectCreated(await call(a, "POST", org(a, "/leads"), { customerId: ids.customer, stageId: ids.stage, source: "Walk-in" }), "lead A").id;
  ids.task = expectCreated(await call(a, "POST", org(a, "/tasks"), { title: "Call Alpha back", dueAt: new Date(Date.now() + 3_600_000).toISOString(), customerId: ids.customer, leadId: ids.lead }), "task A").id;
  ids.appointment = expectCreated(await call(a, "POST", org(a, "/appointments"), { customerId: ids.customer, leadId: ids.lead, title: "Consultation", startsAt: new Date(Date.now() + 86_400_000).toISOString() }), "appointment A").id;
  expectCreated(await call(a, "POST", org(a, `/customers/${ids.customer}/consents`), { channel: "EMAIL", purpose: "Marketing messages", action: "GRANTED", source: "Front desk", occurredAt: new Date().toISOString() }), "consent A");
  customerB = expectCreated(await call(b, "POST", org(b, "/customers"), { fullName: "Beta Patient", phone: "+91 91234 56789" }), "customer B").id;
});

after(async () => {
  await app?.close();
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("organisation membership", () => {
  test("a user cannot open another organisation's routes", async () => {
    for (const path of ["/customers", `/customers/${ids.customer}`, "/leads", "/tasks", "/appointments", "/settings", "/members", "/audit-logs", "/customers/export"]) {
      const result = await call(b, "GET", org(a, path));
      assert.equal(result.status, 403, `GET ${path} as B in A's organisation returned ${result.status}`);
      assertNoLeak(result, `GET ${path}`);
    }
    const write = await call(b, "PATCH", org(a, `/customers/${ids.customer}`), { fullName: "Changed by B" });
    assert.equal(write.status, 403);
  });

  test("requests without a session are rejected", async () => {
    assert.equal((await call(null, "GET", org(a, "/customers"))).status, 401);
  });
});

describe("records of another organisation, by id", () => {
  test("customers cannot be read, changed or deleted", async () => {
    assert.equal((await call(b, "GET", org(b, `/customers/${ids.customer}`))).status, 404);
    assert.equal((await call(b, "PATCH", org(b, `/customers/${ids.customer}`), { fullName: "Changed by B" })).status, 404);
    assert.equal((await call(b, "DELETE", org(b, `/customers/${ids.customer}`))).status, 404);
    const consents = await call(b, "GET", org(b, `/customers/${ids.customer}/consents`));
    assert.equal(consents.status, 404);
    assert.equal((await call(b, "POST", org(b, `/customers/${ids.customer}/consents`), { channel: "EMAIL", purpose: "Marketing messages", action: "WITHDRAWN", source: "B", occurredAt: new Date().toISOString() })).status, 404);
    const stillA = await call(a, "GET", org(a, `/customers/${ids.customer}`));
    assert.equal(stillA.status, 200);
    assert.equal(stillA.body.fullName, secret.name);
    assert.equal(stillA.body.deletedAt, null);
  });

  test("leads, tasks and appointments cannot be read or changed", async () => {
    assert.equal((await call(b, "GET", org(b, `/leads/${ids.lead}`))).status, 404);
    assert.equal((await call(b, "PATCH", org(b, `/leads/${ids.lead}`), { priority: "LOW" })).status, 404);
    assert.equal((await call(b, "PATCH", org(b, `/tasks/${ids.task}`), { status: "CANCELLED" })).status, 404);
    assert.equal((await call(b, "PATCH", org(b, `/appointments/${ids.appointment}`), { status: "CANCELLED" })).status, 404);
    const [lead, task, appointment] = await runAsSystem(() => Promise.all([
      prisma.lead.findUnique({ where: { id: ids.lead } }),
      prisma.followUpTask.findUnique({ where: { id: ids.task } }),
      prisma.appointment.findUnique({ where: { id: ids.appointment } }),
    ]));
    assert.equal(lead?.priority, "NORMAL");
    assert.equal(task?.status, "OPEN");
    assert.equal(appointment?.status, "SCHEDULED");
  });
});

describe("lists, search, export and reports", () => {
  test("lists and searches show only the organisation's own records", async () => {
    for (const path of [
      "/customers", `/customers?q=${encodeURIComponent("Alpha Secret")}`, "/customers?q=9876501234", `/customers?q=${encodeURIComponent(secret.email)}`,
      "/leads", "/tasks", "/appointments", `/appointments?customerId=${ids.customer}`, "/members", "/branches", "/stages",
      "/customers/duplicates", "/audit-logs", "/analytics/dashboard", "/settings",
    ]) {
      const result = await call(b, "GET", org(b, path));
      assert.equal(result.status, 200, `GET ${path}: ${result.status} ${result.text}`);
      assertNoLeak(result, `GET ${path}`);
    }
  });

  test("customer export contains only the organisation's customers", async () => {
    const result = await call(b, "GET", org(b, "/customers/export"));
    assert.equal(result.status, 200);
    assert.ok(result.text.includes("Beta Patient"));
    assertNoLeak(result, "CSV export");
  });

  test("dashboard counts ignore other organisations", async () => {
    const result = await call(b, "GET", org(b, "/analytics/dashboard"));
    assert.equal(result.body.customers, 1);
    assert.equal(result.body.openLeads, 0);
    assert.equal(result.body.openTasks, 0);
  });
});

describe("references to another organisation's records", () => {
  test("cannot attach new records to them", async () => {
    const lead = await call(b, "POST", org(b, "/leads"), { customerId: ids.customer, stageId: stageB, source: "Walk-in" });
    assert.ok(lead.status >= 400 && lead.status < 500, `lead on A's customer: ${lead.status}`);
    const foreignStage = await call(b, "POST", org(b, "/leads"), { customerId: customerB, stageId: ids.stage, source: "Walk-in" });
    assert.ok(foreignStage.status >= 400 && foreignStage.status < 500, `lead in A's stage: ${foreignStage.status}`);
    const task = await call(b, "POST", org(b, "/tasks"), { title: "x", dueAt: new Date().toISOString(), customerId: ids.customer });
    assert.ok(task.status >= 400 && task.status < 500, `task on A's customer: ${task.status}`);
    const taskOnLead = await call(b, "POST", org(b, "/tasks"), { title: "x", dueAt: new Date().toISOString(), leadId: ids.lead });
    assert.ok(taskOnLead.status >= 400 && taskOnLead.status < 500, `task on A's lead: ${taskOnLead.status}`);
    const appointment = await call(b, "POST", org(b, "/appointments"), { customerId: ids.customer, title: "x", startsAt: new Date(Date.now() + 86_400_000).toISOString() });
    assert.ok(appointment.status >= 400 && appointment.status < 500, `appointment for A's customer: ${appointment.status}`);
    const assignee = await call(b, "POST", org(b, "/customers"), { fullName: "Assigned elsewhere", assignedUserId: a.userId });
    assert.ok(assignee.status >= 400 && assignee.status < 500, `customer assigned to A's user: ${assignee.status}`);
    const count = await runAsSystem(() => prisma.lead.count({ where: { customerId: ids.customer } }));
    assert.equal(count, 1);
  });

  test("cannot merge them into an own customer", async () => {
    const result = await call(b, "POST", org(b, "/customers/merge"), { primaryId: customerB, duplicateIds: [ids.customer] });
    assert.ok(result.status >= 400 && result.status < 500, `merge: ${result.status}`);
    const customer = await runAsSystem(() => prisma.customer.findUnique({ where: { id: ids.customer } }));
    assert.equal(customer?.deletedAt, null);
    assert.equal(customer?.organisationId, a.organisationId);
  });

  test("duplicate matching never links to another organisation's customer", async () => {
    // A third organisation, so the new same-phone customer does not trip the leak checks on B.
    const c = await createTenant("Gamma");
    const result = await call(c, "POST", org(c, "/leads/quick"), { fullName: "Same phone", phone: secret.phone, source: "Walk-in" });
    const created = expectCreated(result, "quick lead in C");
    assert.equal(created.existingCustomer, false);
    assert.notEqual(created.customer.id, ids.customer);
  });
});

describe("API keys and public lead capture", () => {
  test("an API key only reaches its own organisation", async () => {
    const key = expectCreated(await call(b, "POST", org(b, "/integrations/api-keys"), { name: "Test", scopes: ["customers:read", "leads:read"] }), "API key B").key as string;
    for (const path of ["/public-api/v1/customers", "/public-api/v1/leads"]) {
      const result = await call(null, "GET", path, undefined, { authorization: `Bearer ${key}` });
      assert.equal(result.status, 200, `${path}: ${result.status} ${result.text}`);
      assertNoLeak(result, `API ${path}`);
    }
    const keyList = await call(a, "GET", org(a, "/integrations/api-keys"));
    assert.ok(!keyList.text.includes(key.slice(0, 11)), "organisation A sees organisation B's API key");
  });

  test("a website enquiry lands only in the organisation that owns the form key", async () => {
    const settings = expectCreated(await call(a, "GET", org(a, "/settings")), "settings A");
    const enquiry = await call(null, "POST", `/public/lead-capture/${settings.publicLeadKey}`, { fullName: "Form Visitor", email: "form.visitor@example.test" });
    expectCreated(enquiry, "lead capture");
    const rows = await runAsSystem(() => prisma.customer.findMany({ where: { emailNormalized: "form.visitor@example.test", organisationId: { in: [a.organisationId, b.organisationId] } }, select: { organisationId: true } }));
    assert.deepEqual(rows.map((r) => r.organisationId), [a.organisationId]);
    const bSearch = await call(b, "GET", org(b, "/customers?q=form.visitor"));
    assert.equal(bSearch.body.data.length, 0);
  });
});

describe("sign-up and sign-in", () => {
  test("sign-up creates only the account; onboarding creates the organisation with its defaults; sign-in lists only the user's own organisations", async () => {
    const email = `rls-test+${randomUUID()}@example.test`;
    const password = "Correct-Horse-Battery-9";
    // organisationName is still accepted from older clients, and ignored.
    const registered = await call(null, "POST", "/auth/register", { fullName: "New Owner", email, password, organisationName: "Delta Clinic (test)" });
    const { userId } = expectCreated(registered, "register");
    trackUser(userId);
    const login = await fetch(`${baseUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
    const signedIn = await login.json() as { organisations: Array<{ organisation: { id: string } }>; onboarding: unknown };
    assert.ok(login.ok, JSON.stringify(signedIn));
    assert.deepEqual(signedIn.organisations, [], "no organisation before onboarding");
    assert.equal(signedIn.onboarding, null);
    const cookie = /zyva_session=[^;]+/.exec(login.headers.get("set-cookie") ?? "")?.[0];
    assert.ok(cookie, "no session cookie");
    const person = { label: "Delta", organisationId: "", userId, branchId: "", cookie };
    const saved = await call(person, "PUT", "/onboarding/session", { step: "review", data: {
      industryKey: "healthcare", categoryKey: "healthcare_clinic", sizing: { employeeCount: 4, locationCount: 1 },
      modules: ["communication", "reports"], workflows: [], aiAgents: [],
      details: { name: "Delta Clinic (test)", country: "IN", timezone: "Asia/Kolkata" },
    } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal((await call(person, "GET", "/auth/me")).body.onboarding.id, saved.body.session.id, "the onboarding in progress is reported for resuming");
    const done = await call(person, "POST", "/onboarding/complete", { sessionId: saved.body.session.id, confirmed: true });
    assert.equal(done.status, 200, done.text);
    const newOrg = done.body.organisation.id as string;
    trackOrganisation(newOrg);
    const owner: Tenant = { label: "Delta", organisationId: newOrg, userId, branchId: "", cookie };
    const stages = await call(owner, "GET", org(owner, "/stages"));
    assert.equal(stages.status, 200);
    assert.ok(stages.body.length >= 2, "default stages were not created");
    const me = await call(owner, "GET", "/auth/me");
    assert.deepEqual(me.body.organisations.map((m: { organisation: { id: string } }) => m.organisation.id), [newOrg]);
    assertNoLeak(me, "/auth/me");
    assert.equal((await call(owner, "GET", org(a, "/customers"))).status, 403);
  });
});

describe("concurrent requests", () => {
  test("parallel requests from both organisations each get their own data", async () => {
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => {
      const [tenant, id] = i % 2 ? [a, ids.customer] : [b, customerB];
      return call(tenant, "GET", org(tenant, `/customers/${id}`)).then((r) => ({ ok: r.status === 200 && r.body.id === id, i }));
    }));
    assert.deepEqual(results.filter((r) => !r.ok), []);
  });
});
