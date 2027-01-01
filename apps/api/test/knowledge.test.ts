// Company knowledge: the company tab, products and stories (versioned, per organisation), draft and
// published versions, its placeholders in templates, starter templates, and AI drafts that use only
// what the business published.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { DEFAULT_STARTERS, DRAFT_SYSTEM, missingKnowledge, type Draft } from "../src/modules/knowledge/knowledge.js";
import { sizeBand, useDrafter } from "../src/modules/knowledge/knowledge.module.js";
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
  basedOn: 0, displayName: "Northwind Studio", industry: "Interior design", companySize: "11-50", linkedin: "https://www.linkedin.com/company/northwind-example",
  about: "We design and fit out small offices.", details: "Studio in Pune, open Monday to Saturday.", customers: "Start-ups and small firms in Pune",
  faqs: [{ question: "Do you work weekends?", answer: "Yes, to avoid disrupting your team." }],
  tone: "Friendly and to the point", avoid: "cheapest, guaranteed",
  website: "https://northwind.example", bookingLink: "https://northwind.example/book", phone: "+91 98765 43210", ...over,
});
const product = (over: Record<string, unknown> = {}) => ({
  name: "Office fit-out", description: "Design and build, in four weeks", price: "From ₹2,00,000", valueProposition: "A finished office without managing builders",
  painPoints: ["Builders overrun", "", "No time to manage a project"], features: ["Fixed price", "Four-week schedule"], ...over,
});
const story = (over: Record<string, unknown> = {}) => ({
  kind: "CASE_STUDY", title: "A start-up moves in on time", customer: "A Pune fintech start-up", story: "We fitted out their 30-seat office while they kept working.", outcomes: ["Moved in 2 days early"], ...over,
});
const k = (t: Tenant, rest = "") => `/organisations/${t.organisationId}/knowledge${rest}`;
/** Company fields, one product and one story, published. */
async function publishedKnowledge(t: Tenant, over: Record<string, unknown> = {}) {
  ok(await call(t, "PUT", k(t), knowledge(over)), "company");
  ok(await call(t, "POST", k(t, "/products"), product()), "product");
  const view = ok(await call(t, "POST", k(t, "/stories"), story()), "story");
  return ok(await call(t, "POST", k(t, "/publish"), { basedOn: view.revision }), "publish");
}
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
    assert.equal(empty.revision, 0);
    assert.equal(empty.published, null);
    assert.equal(empty.unpublishedChanges, false);
    const saved = ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge()), "save");
    assert.equal(saved.version, 1);
    assert.equal(saved.company.industry, "Interior design");
    assert.equal(saved.company.companySize, "11-50");
    assert.equal(saved.unpublishedChanges, true, "saved, not yet published");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge())).body.code, "KNOWLEDGE_CHANGED", "based on nothing, but it exists now");
    const again = ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 1, tone: "Warm" })), "second save");
    assert.equal(again.version, 2);
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 1 }))).status, 409);

    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, bookingLink: "javascript:alert(1)" }))).status, 400, "links are https");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, faqs: Array.from({ length: 31 }, (_, i) => ({ question: `Question ${i}?`, answer: "Yes" })) }))).status, 400, "at most 30 questions");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, companySize: "12" }))).status, 400, "a size band");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, linkedin: "https://evil.example/linkedin.com/x" }))).status, 400, "a LinkedIn link");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, offers: [] }))).status, 400, "offers moved to products");
    assert.equal((await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge({ basedOn: 2, secret: "x" }))).status, 400, "unknown fields");

    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal(ok(await call(agent, "GET", `/organisations/${t.organisationId}/knowledge`), "member reads").company.tone, "Warm");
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

describe("products and stories", () => {
  test("products: added at the end, edited with their version, removed; blank lines dropped; a stale edit is refused", async () => {
    const t = await createTenant("KnowProd");
    const first = ok(await call(t, "POST", k(t, "/products"), product()), "add");
    assert.equal(first.version, 0, "the company fields are still unsaved");
    assert.equal(first.revision, 1);
    const p = first.products[0];
    assert.deepEqual(p.painPoints, ["Builders overrun", "No time to manage a project"]);
    const second = ok(await call(t, "POST", k(t, "/products"), product({ name: "Design only", price: "" })), "second");
    assert.deepEqual(second.products.map((x: any) => x.name), ["Office fit-out", "Design only"]);

    const edited = ok(await call(t, "PATCH", k(t, `/products/${p.id}`), product({ basedOn: 1, price: "On request" })), "edit");
    assert.equal(edited.products[0].price, "On request");
    assert.equal(edited.products[0].version, 2);
    assert.equal((await call(t, "PATCH", k(t, `/products/${p.id}`), product({ basedOn: 1 }))).body.code, "KNOWLEDGE_CHANGED", "stale");
    assert.equal((await call(t, "PATCH", k(t, `/products/${randomUUID()}`), product({ basedOn: 1 }))).status, 404);
    assert.equal((await call(t, "PATCH", k(t, "/products/not-an-id"), product({ basedOn: 1 }))).status, 400);
    assert.equal((await call(t, "POST", k(t, "/products"), product({ name: "x" }))).status, 400, "a name");
    assert.equal((await call(t, "POST", k(t, "/products"), product({ painPoints: Array.from({ length: 11 }, (_, i) => `Pain ${i}`) }))).status, 400, "at most 10 pain points");
    assert.equal((await call(t, "POST", k(t, "/products"), product({ features: ["x".repeat(201)] }))).status, 400, "short lines");
    assert.equal((await call(t, "POST", k(t, "/products"), { ...product(), organisationId: randomUUID() })).status, 400, "unknown fields");

    const removed = ok(await call(t, "DELETE", k(t, `/products/${p.id}`)), "delete");
    assert.deepEqual(removed.products.map((x: any) => x.name), ["Design only"]);
    assert.equal((await call(t, "DELETE", k(t, `/products/${p.id}`))).status, 404, "gone");
    assert.equal(removed.revision, 4, "every change moves the draft on");

    // The company form was loaded before any product existed: it still saves.
    assert.equal(ok(await call(t, "PUT", k(t), knowledge()), "company after products").version, 1);
    const actions = await runAsSystem(() => prisma.auditLog.findMany({ where: { organisationId: t.organisationId, action: { startsWith: "knowledge.product" } }, select: { action: true, metadata: true } }));
    assert.deepEqual(actions.map((a) => a.action).sort(), ["knowledge.product_created", "knowledge.product_created", "knowledge.product_deleted", "knowledge.product_updated"]);
    assert.doesNotMatch(JSON.stringify(actions), /fit-out|Builders/i, "the audit log keeps no content");
  });

  test("a workspace keeps at most 30 products", async () => {
    const t = await createTenant("KnowCap");
    await runForTenant(t.organisationId, () => prisma.knowledgeProduct.createMany({ data: Array.from({ length: 29 }, (_, i) => ({ organisationId: t.organisationId, name: `Product ${i}`, position: i + 1 })) }));
    ok(await call(t, "POST", k(t, "/products"), product()), "the 30th");
    const refused = await call(t, "POST", k(t, "/products"), product({ name: "One too many" }));
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, "KNOWLEDGE_LIMIT");
  });

  test("stories: a kind, the story and outcomes; edited and removed the same way", async () => {
    const t = await createTenant("KnowStory");
    const s = ok(await call(t, "POST", k(t, "/stories"), story()), "add").stories[0];
    assert.equal(s.kind, "CASE_STUDY");
    assert.deepEqual(s.outcomes, ["Moved in 2 days early"]);
    assert.equal((await call(t, "POST", k(t, "/stories"), story({ kind: "REVIEW" }))).status, 400, "known kinds");
    assert.equal((await call(t, "POST", k(t, "/stories"), story({ story: "" }))).status, 400, "the story");
    const edited = ok(await call(t, "PATCH", k(t, `/stories/${s.id}`), story({ basedOn: 1, kind: "TESTIMONIAL", story: "\"They finished early.\"" })), "edit").stories[0];
    assert.equal(edited.kind, "TESTIMONIAL");
    assert.equal((await call(t, "PATCH", k(t, `/stories/${s.id}`), story({ basedOn: 1 }))).status, 409);
    assert.equal(ok(await call(t, "DELETE", k(t, `/stories/${s.id}`)), "delete").stories.length, 0);
  });

  test("members read them but cannot change them; other organisations cannot reach them at all", async () => {
    const t = await createTenant("KnowWhoItems");
    const view = ok(await call(t, "POST", k(t, "/products"), product()), "add");
    const id = view.products[0].id;
    const sid = ok(await call(t, "POST", k(t, "/stories"), story()), "story").stories[0].id;
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal(ok(await call(agent, "GET", k(t)), "reads").products.length, 1);
    for (const [method, path, body] of [["POST", "/products", product()], ["PATCH", `/products/${id}`, product({ basedOn: 1 })], ["DELETE", `/products/${id}`, undefined],
      ["POST", "/stories", story()], ["PATCH", `/stories/${sid}`, story({ basedOn: 1 })], ["DELETE", `/stories/${sid}`, undefined], ["POST", "/publish", { basedOn: 2 }]] as const) {
      assert.equal((await call(agent, method, k(t, path), body)).status, 403, `${method} ${path}`);
    }

    const other = await createTenant("KnowOtherItems");
    assert.equal((await call(other, "PATCH", k(t, `/products/${id}`), product({ basedOn: 1 }))).status, 403, "another organisation's route");
    // Through its own organisation, with this organisation's ids: not found, and nothing changes.
    assert.equal((await call(other, "PATCH", k(other, `/products/${id}`), product({ basedOn: 1, name: "Hijacked" }))).status, 404);
    assert.equal((await call(other, "DELETE", k(other, `/products/${id}`))).status, 404);
    assert.equal((await call(other, "PATCH", k(other, `/stories/${sid}`), story({ basedOn: 1 }))).status, 404);
    assert.equal((await call(other, "DELETE", k(other, `/stories/${sid}`))).status, 404);
    assert.equal(ok(await call(other, "GET", k(other)), "its own").products.length, 0);
    const still = await runAsSystem(() => prisma.knowledgeProduct.findUniqueOrThrow({ where: { id } }));
    assert.equal(still.name, "Office fit-out");
    assert.equal(still.organisationId, t.organisationId);
  });

  test("switched off for an organisation, the product routes are refused too", async () => {
    const t = await createTenant("KnowOffItems");
    await runAsSystem(() => prisma.organisation.update({ where: { id: t.organisationId }, data: { featureOverrides: { companyKnowledge: false } } }));
    assert.equal((await call(t, "POST", k(t, "/products"), product())).status, 403);
    assert.equal((await call(t, "POST", k(t, "/publish"), { basedOn: 1 })).status, 403);
  });

  test("suggested size bands", () => {
    assert.deepEqual([1, 10, 11, 50, 51, 200, 201, 500, 501, 1000, 1001].map(sizeBand), ["1-10", "1-10", "11-50", "11-50", "51-200", "51-200", "201-500", "201-500", "501-1000", "501-1000", "1000+"]);
  });
});

describe("draft and published", () => {
  test("publishing copies the draft; later changes wait for the next publish; each version is kept and never changed", async () => {
    const t = await createTenant("KnowPub");
    assert.equal((await call(t, "POST", k(t, "/publish"), { basedOn: 1 })).body.code, "KNOWLEDGE_EMPTY", "nothing yet");
    const v1 = await publishedKnowledge(t);
    assert.equal(v1.published.version, 1);
    assert.equal(v1.unpublishedChanges, false);
    assert.equal((await call(t, "POST", k(t, "/publish"), { basedOn: v1.revision })).body.code, "KNOWLEDGE_PUBLISHED", "nothing new");

    const id = await customer(t);
    const tpl = ok(await template(t, "Call {{phone}}"), "template");
    const changed = ok(await call(t, "PUT", k(t), knowledge({ basedOn: v1.version, phone: "+91 11111 22222" })), "change the phone");
    assert.equal(changed.unpublishedChanges, true);
    assert.equal((await call(t, "POST", k(t, "/publish"), { basedOn: v1.revision })).body.code, "KNOWLEDGE_CHANGED", "publish what you saw");

    ok(await call(t, "POST", `/organisations/${t.organisationId}/messages`, { customerId: id, templateId: tpl.id }), "send before publishing");
    const v2 = ok(await call(t, "POST", k(t, "/publish"), { basedOn: changed.revision }), "publish");
    assert.equal(v2.published.version, 2);
    ok(await call(t, "POST", `/organisations/${t.organisationId}/messages`, { customerId: id, templateId: tpl.id }), "send after");
    const bodies = await runAsSystem(() => prisma.message.findMany({ where: { organisationId: t.organisationId, templateId: tpl.id }, orderBy: { createdAt: "asc" }, select: { body: true } }));
    assert.deepEqual(bodies.map((b) => b.body), ["Call +91 98765 43210", "Call +91 11111 22222"]);

    const versions = await runAsSystem(() => prisma.knowledgePublication.findMany({ where: { organisationId: t.organisationId }, orderBy: { version: "asc" } }));
    assert.deepEqual(versions.map((v) => v.version), [1, 2]);
    assert.equal((versions[0]!.content as any).phone, "+91 98765 43210", "version 1 as it was");
    assert.equal((versions[0]!.content as any).products[0].name, "Office fit-out");
    await assert.rejects(runAsSystem(() => prisma.knowledgePublication.update({ where: { id: versions[0]!.id }, data: { revision: 99 } })), /cannot be changed/);
    const audits = await runAsSystem(() => prisma.auditLog.findMany({ where: { organisationId: t.organisationId, action: "knowledge.published" }, select: { metadata: true } }));
    assert.deepEqual(audits.map((a) => (a.metadata as any).version).sort(), [1, 2]);
  });

  test("two people publishing at once get one version each, or a conflict", async () => {
    const t = await createTenant("KnowRace");
    const view = ok(await call(t, "PUT", k(t), knowledge()), "company");
    const results = await Promise.all([1, 2, 3].map(() => call(t, "POST", k(t, "/publish"), { basedOn: view.revision })));
    assert.equal(results.filter((r) => r.status === 200).length, 1);
    assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409));
    assert.equal(await runAsSystem(() => prisma.knowledgePublication.count({ where: { organisationId: t.organisationId } })), 1);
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
    const draft = ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge()), "add them");
    assert.equal((await call(t, "POST", `/organisations/${t.organisationId}/messages`, { customerId: id, templateId: needsLink.id })).body.code, "KNOWLEDGE_MISSING", "saved but not published");
    ok(await call(t, "POST", k(t, "/publish"), { basedOn: draft.revision }), "publish");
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
    const draftOnly = ok(await call(t, "PUT", `/organisations/${t.organisationId}/knowledge`, knowledge()), "knowledge");
    assert.match((await call(t, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "MARKETING", goal: "Tell past customers about our new service" })).body.message, /Publish/, "drafts use only published knowledge");
    ok(await call(t, "POST", k(t, "/products"), product()), "product");
    ok(await call(t, "POST", k(t, "/stories"), story()), "story");
    ok(await call(t, "POST", k(t, "/publish"), { basedOn: draftOnly.revision + 2 }), "publish");
    ok(await call(t, "POST", k(t, "/products"), product({ name: "Secret unpublished launch" })), "a draft product");
    await customer(t);
    const draft = ok(await call(t, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "MARKETING", goal: "Tell past customers about our new service" }), "draft");
    assert.equal(draft.body, nextDraft.body);
    assert.equal(draft.subject, nextDraft.subject);
    const sent = prompts.at(-1)!;
    assert.equal(sent.system, DRAFT_SYSTEM);
    assert.match(sent.prompt, /Office fit-out/);
    assert.match(sent.prompt, /No time to manage a project/, "pain points");
    assert.match(sent.prompt, /Moved in 2 days early/, "outcomes");
    assert.match(sent.prompt, /Interior design/);
    assert.doesNotMatch(sent.prompt, /Secret unpublished launch/, "the unpublished draft is not used");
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
    await publishedKnowledge(t, { bookingLink: null });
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
    await publishedKnowledge(t);
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "SERVICE", goal: "Say thanks after a visit" })).status, 403);
    fail = new Error("socket hang up");
    const down = await call(t, "POST", `/organisations/${t.organisationId}/messaging/templates/draft`, { channel: "EMAIL", purpose: "SERVICE", goal: "Say thanks after a visit" });
    assert.equal(down.status, 500);
    assert.doesNotMatch(down.text, /socket hang up/, "internal errors stay internal");
  });
});
