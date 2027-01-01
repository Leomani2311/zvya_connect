// Company knowledge: saving it (versioned, per organisation), its placeholders in templates, starter
// templates, and AI drafts that use only what the business entered.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { DEFAULT_STARTERS, DRAFT_SYSTEM, missingKnowledge, type Draft } from "../src/modules/knowledge/knowledge.js";
import { useDrafter } from "../src/modules/knowledge/knowledge.module.js";
import { TemplateDefinition } from "../src/modules/onboarding/template-definition.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.74.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;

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

// ---------- A simulated model ----------
const prompts: Array<{ system: string; prompt: string }> = [];
let nextDraft: Draft = { name: "Spring offer", subject: "Something new at {{business_name}}", body: "Hi {{first_name}}, we have a new service at {{business_name}}. Book here: {{booking_link}}", notes: [] };
let fail: Error | null = null;

const knowledge = (over: Record<string, unknown> = {}) => ({
  basedOn: 0, displayName: "Northwind Studio", about: "We design and fit out small offices.", customers: "Start-ups and small firms in Pune",
  offers: [{ name: "Office fit-out", description: "Design and build, in four weeks", price: "From ₹2,00,000" }],
  faqs: [{ question: "Do you work weekends?", answer: "Yes, to avoid disrupting your team." }],
  proof: [{ text: "Fitted out 40 offices since 2019" }], tone: "Friendly and to the point", avoid: "cheapest, guaranteed",
  website: "https://northwind.example", bookingLink: "https://northwind.example/book", phone: "+91 98765 43210", ...over,
});
const template = (t: Tenant, body: string, name = `T ${randomUUID().slice(0, 6)}`) =>
  call(t, "POST", `/organisations/${t.organisationId}/messaging/templates`, { name, channel: "EMAIL", purpose: "SERVICE", subject: "Hello", body });
async function customer(t: Tenant) {
  const id = randomUUID();
  await runForTenant(t.organisationId, () => prisma.customer.create({ data: { id, organisationId: t.organisationId, fullName: "Asha Rao", email: `asha-${id.slice(0, 6)}@example.test`, emailNormalized: `asha-${id.slice(0, 6)}@example.test`, source: "Test" } }));
  return id;
}

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  useDrafter(async (system, prompt) => {
    prompts.push({ system, prompt });
    if (fail) throw fail;
    return nextDraft;
  });
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
beforeEach(() => { fail = null; delete process.env.AI_DRAFTS_DAILY_LIMIT; });
after(async () => {
  useDrafter(null);
  await app.close();
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("company knowledge", () => {
  test("owners save it, versioned; a stale save is refused; members read it but cannot change it", async () => {
    const t = await createTenant("KnowSave");
    const empty = ok(await call(t, "GET", `/organisations/${t.organisationId}/knowledge`), "empty");
    assert.equal(empty.version, 0);
    assert.equal(empty.suggested.displayName, "KnowSave Clinic (test)");
    assert.ok(empty.placeholders.includes("booking_link") && !empty.placeholders.includes("clinic_name"));
    const saved = ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge()), "save");
    assert.equal(saved.version, 1);
    assert.equal(saved.offers[0].name, "Office fit-out");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge())).body.code, "KNOWLEDGE_CHANGED", "based on nothing, but it exists now");
    const again = ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 1, tone: "Warm" })), "second save");
    assert.equal(again.version, 2);
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 1 }))).status, 409);

    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, bookingLink: "javascript:alert(1)" }))).status, 400, "links are https");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, offers: Array.from({ length: 31 }, (_, i) => ({ name: `Offer ${i}` })) }))).status, 400, "at most 30 offers");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, secret: "x" }))).status, 400, "unknown fields");

    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal(ok(await call(agent, "GET", `/organisations/${t.organisationId}/knowledge`), "member reads").tone, "Warm");
    assert.equal((await call(agent, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2 }))).status, 403);
    const other = await createTenant("KnowOther");
    assert.equal((await call(other, "GET", `/organisations/${t.organisationId}/knowledge`)).status, 403, "another organisation");
    assert.equal(ok(await call(other, "GET", `/organisations/${other.organisationId}/knowledge`), "its own").version, 0);
    assert.equal(await runAsSystem(() => prisma.auditLog.count({ where: { organisationId: t.organisationId, action: "knowledge.updated" } })), 2);
  });

  test("switched off for an organisation, it is refused", async () => {
    const t = await createTenant("KnowOff");
    await runAsSystem(() => prisma.organisation.update({ where: { id: t.organisationId }, data: { featureOverrides: { companyKnowledge: false } } }));
    assert.equal((await call(t, "GET", `/organisations/${t.organisationId}/knowledge`)).status, 403);
  });
});

describe("placeholders", () => {
  test("templates use business_name, booking_link, website and phone; clinic_name still works; unknown ones are refused", async () => {
    const t = await createTenant("KnowVars");
    assert.equal((await template(t, "Hi {{first_name}}, {{discount_code}}")).status, 400);
    ok(await template(t, "Hi {{first_name}} from {{business_name}} ({{clinic_name}})"), "known placeholders");
    const needsLink = ok(await template(t, "Book at {{booking_link}} or call {{phone}}"), "saved even before the link exists");
    const id = await customer(t);
    const refused = await call(t, "POST", `/organisations/${t.organisationId}/messages`, { customerId: id, templateId: needsLink.id });
    assert.equal(refused.body.code, "KNOWLEDGE_MISSING");
    assert.match(refused.body.message, /a booking link and a phone number/);
    ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge()), "add them");
    const sent = await call(t, "POST", `/organisations/${t.organisationId}/messages`, { customerId: id, templateId: needsLink.id });
    assert.notEqual(sent.body?.code, "KNOWLEDGE_MISSING");
    const message = await runAsSystem(() => prisma.message.findFirst({ where: { organisationId: t.organisationId, templateId: needsLink.id } }));
    assert.equal(message?.body, "Book at https://northwind.example/book or call +91 98765 43210");
  });

  test("missingKnowledge names only what a template needs", () => {
    const vars = { business_name: "X", booking_link: "", website: "https://x.example", phone: "" };
    assert.deepEqual(missingKnowledge(vars, "Hi {{first_name}} {{website}}"), []);
    assert.deepEqual(missingKnowledge(vars, "{{booking_link}}", "{{phone}} {{booking_link}}"), ["a booking link", "a phone number"]);
  });
});

describe("starter templates", () => {
  test("a business template's starters are checked like templates", () => {
    const base = TemplateDefinition.parse({ modules: {}, settings: { pipelineStages: [{ key: "new", name: "New", outcome: "OPEN" }, { key: "won", name: "Won", outcome: "WON" }, { key: "lost", name: "Lost", outcome: "LOST" }], leadSources: ["Website"] } });
    assert.deepEqual(base.messageTemplates, []);
    const starter = { key: "welcome", name: "Welcome", channel: "EMAIL", purpose: "SERVICE", subject: "Hi", body: "Hi {{first_name}}" };
    assert.equal(TemplateDefinition.safeParse({ ...base, messageTemplates: [starter] }).success, true);
    assert.equal(TemplateDefinition.safeParse({ ...base, messageTemplates: [{ ...starter, body: "Hi {{patient_id}}" }] }).success, false, "unknown placeholder");
    assert.equal(TemplateDefinition.safeParse({ ...base, messageTemplates: [starter, { ...starter, name: "Other" }] }).success, false, "duplicate key");
    for (const s of DEFAULT_STARTERS) assert.doesNotMatch(`${s.name} ${s.subject} ${s.body}`, /clinic|patient|treatment|doctor/i, "neutral wording");
  });

  test("owners add the neutral starters once; WhatsApp ones need approval; members without campaigns.manage cannot", async () => {
    const t = await createTenant("KnowStart");
    const list = ok(await call(t, "GET", `/organisations/${t.organisationId}/messaging/starters`), "list");
    assert.deepEqual(list.map((s: any) => s.key), DEFAULT_STARTERS.map((s) => s.key));
    assert.ok(list.every((s: any) => !s.added));
    const added = ok(await call(t, "POST", `/organisations/${t.organisationId}/messaging/starters`, { keys: ["welcome_enquiry", "follow_up"] }), "add");
    assert.equal(added.added, 2);
    assert.equal(ok(await call(t, "POST", `/organisations/${t.organisationId}/messaging/starters`, { keys: ["welcome_enquiry"] }), "again").added, 0, "once");
    assert.equal((await call(t, "POST", `/organisations/${t.organisationId}/messaging/starters`, { keys: ["nope"] })).status, 400);
    const templates = await runAsSystem(() => prisma.messageTemplate.findMany({ where: { organisationId: t.organisationId } }));
    assert.deepEqual(templates.map((x) => x.starterKey).sort(), ["follow_up", "welcome_enquiry"]);
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "POST", `/organisations/${t.organisationId}/messaging/starters`, { keys: ["win_back"] })).status, 403);
  });
});

describe("AI drafts", () => {
  test("a draft uses the company knowledge only, is not saved, and is counted", async () => {
    const t = await createTenant("KnowDraft");
    assert.equal((await call(t, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "MARKETING", goal: "Tell past customers about our new service" })).body.code, "KNOWLEDGE_EMPTY");
    ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge()), "knowledge");
    await customer(t);
    const draft = ok(await call(t, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "MARKETING", goal: "Tell past customers about our new service" }), "draft");
    assert.equal(draft.body, nextDraft.body);
    assert.equal(draft.subject, nextDraft.subject);
    const sent = prompts.at(-1)!;
    assert.equal(sent.system, DRAFT_SYSTEM);
    assert.match(sent.prompt, /Office fit-out/);
    assert.match(sent.prompt, /"hasBookingLink":true/);
    assert.doesNotMatch(sent.prompt, /Asha|example\.test|northwind\.example\/book/, "no customer data, no raw links");
    assert.equal(await runAsSystem(() => prisma.messageTemplate.count({ where: { organisationId: t.organisationId } })), 0, "nothing saved");
    assert.equal(await runAsSystem(() => prisma.auditLog.count({ where: { organisationId: t.organisationId, action: "template.ai_drafted" } })), 1);

    // Saved by the person, marked as AI-drafted.
    ok(await call(t, "POST", `/organisations/${t.organisationId}/messaging/templates`, { name: draft.name, channel: "EMAIL", purpose: "MARKETING", subject: draft.subject, body: draft.body, aiDrafted: true }), "save the draft");
    assert.equal((await runAsSystem(() => prisma.messageTemplate.findFirstOrThrow({ where: { organisationId: t.organisationId } }))).aiDrafted, true);
  });

  test("drafts that break the rules are refused, and the daily cap holds", async () => {
    const t = await createTenant("KnowRules");
    ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ bookingLink: null })), "no booking link");
    const ask = () => call(t, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "SMS", purpose: "SERVICE", goal: "Remind them about tomorrow's visit" });
    const good = nextDraft;
    try {
      nextDraft = { ...good, body: "Book at {{booking_link}}" };
      assert.equal((await ask()).body.code, "DRAFT_UNUSABLE", "a placeholder with no value");
      nextDraft = { ...good, body: "Use code {{coupon}}" };
      assert.equal((await ask()).body.code, "DRAFT_UNUSABLE", "an unknown placeholder");
      nextDraft = { ...good, body: "Hi {{first_name}}, your visit is at [time]" };
      assert.equal((await ask()).body.code, "DRAFT_UNUSABLE", "a blank to fill in");
      nextDraft = { ...good, body: "x".repeat(301) };
      assert.equal((await ask()).body.code, "DRAFT_UNUSABLE", "too long for SMS");
      nextDraft = { ...good, body: "Hi {{first_name}}, see you tomorrow at {{business_name}}." };
      const sms = ok(await ask(), "a good SMS draft");
      assert.equal(sms.subject, null, "no subject for SMS");
      process.env.AI_DRAFTS_DAILY_LIMIT = "6";
      assert.equal((await ask()).status, 200);
      assert.equal((await ask()).status, 429, "six today");
    } finally { nextDraft = good; }
  });

  test("only people who manage templates can draft; an AI outage is reported plainly", async () => {
    const t = await createTenant("KnowWho");
    ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge()), "knowledge");
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "SERVICE", goal: "Say thanks after a visit" })).status, 403);
    fail = new Error("socket hang up");
    const down = await call(t, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "SERVICE", goal: "Say thanks after a visit" });
    assert.equal(down.status, 500);
    assert.doesNotMatch(down.text, /socket hang up/, "internal errors stay internal");
  });
});
