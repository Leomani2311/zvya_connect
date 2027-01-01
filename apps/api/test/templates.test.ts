// Template editor (Sprint T1): draft and published templates, LinkedIn and call scripts (copied,
// never sent), stages and AI instructions, the new placeholders, email formatting, previews, and
// isolation between organisations.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Module, type INestApplication, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { CoreModule } from "../src/modules/core/core.module.js";
import { MESSAGE_PROVIDERS, MessagingService, type Providers } from "../src/modules/messaging/messaging.service.js";
import type { SendRequest } from "../src/modules/messaging/providers.js";
import { checkContent, emailHtml, emailText, render, TemplateContent, TemplateRuleError } from "../src/modules/messaging/templates.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.75.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let workerApp: INestApplicationContext;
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

const sent: SendRequest[] = [];
const fake = async (req: SendRequest) => { sent.push(req); return { providerMessageId: `fake-${randomUUID()}` }; };
const providers: Providers = { email: (_s, req) => fake(req), sms: (_s, _c, req) => fake(req), whatsapp: (_s, _c, req) => fake(req) };
@Module({ imports: [CoreModule], providers: [{ provide: MESSAGE_PROVIDERS, useValue: providers }, MessagingService] })
class SendModule {}

const T = (t: Tenant, rest = "") => `/organisations/${t.organisationId}/messaging/templates${rest}`;
const content = (over: Record<string, unknown> = {}) => ({
  name: `Intro ${randomUUID().slice(0, 6)}`, channel: "EMAIL", purpose: "SERVICE", stage: "INTRODUCTION", subject: "Hello from {{business_name}}",
  body: "Hi {{first_name}}, thanks for your interest.", richText: false, aiInstructions: "Keep it under 80 words.", ...over,
});
async function customer(t: Tenant, over: Record<string, unknown> = {}) {
  const id = randomUUID();
  await runForTenant(t.organisationId, () => prisma.customer.create({ data: { id, organisationId: t.organisationId, fullName: "Asha Rao", email: `asha-${id.slice(0, 6)}@example.test`, emailNormalized: `asha-${id.slice(0, 6)}@example.test`, source: "Test", ...over } }));
  return id;
}
async function emailOn(t: Tenant) {
  await runForTenant(t.organisationId, () => prisma.channelConfig.upsert({ where: { organisationId_channel: { organisationId: t.organisationId, channel: "EMAIL" } }, create: { organisationId: t.organisationId, channel: "EMAIL", provider: "SES", sender: "hello@example.test", active: true }, update: {} }));
}
const send = (t: Tenant, customerId: string, templateId: string) => call(t, "POST", `/organisations/${t.organisationId}/messages`, { customerId, templateId });
const lastMessage = (t: Tenant, templateId: string) => runAsSystem(() => prisma.message.findFirstOrThrow({ where: { organisationId: t.organisationId, templateId }, orderBy: { createdAt: "desc" } }));

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  workerApp = await NestFactory.createApplicationContext(SendModule, { logger: ["error"], abortOnError: false });
});
after(async () => {
  await app.close();
  await workerApp.close();
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("template rules", () => {
  const base = TemplateContent.parse(content());
  test("channels: formatting is for email; LinkedIn and calls have no subject or provider template; WhatsApp needs one to publish", () => {
    assert.throws(() => checkContent({ ...base, channel: "SMS", richText: true }, false), TemplateRuleError);
    const linkedin = checkContent({ ...base, channel: "LINKEDIN", providerTemplate: "x" }, true);
    assert.equal(linkedin.subject, null);
    assert.equal(linkedin.providerTemplate, null);
    assert.doesNotThrow(() => checkContent({ ...base, channel: "WHATSAPP" }, false), "a draft may lack it");
    assert.throws(() => checkContent({ ...base, channel: "WHATSAPP" }, true), /approved WhatsApp template/);
    assert.throws(() => checkContent({ ...base, body: "Hi {{discount}}" }, false), /Unknown placeholder/);
    assert.throws(() => checkContent({ ...base, body: "About {{product_name}}" }, false), /Choose the product/);
    assert.doesNotThrow(() => checkContent({ ...base, body: "Hi {{customer_name}} at {{company_name}}, see you {{appointment_date}}" }, false));
  });

  test("email formatting: escaped first, then bold, italic, links and lists; links in text and URLs stay intact", () => {
    const html = emailHtml("Hi **Asha**, _thanks_!\n\n- one\n- two\n\n[Book](https://x.example/a_b_c) or https://x.example/d_e_f <script>alert(1)</script> [bad](javascript:alert(1))");
    assert.match(html, /<strong>Asha<\/strong>/);
    assert.match(html, /<em>thanks<\/em>/);
    assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
    assert.match(html, /<a href="https:\/\/x\.example\/a_b_c">Book<\/a>/);
    assert.match(html, /<a href="https:\/\/x\.example\/d_e_f">https:\/\/x\.example\/d_e_f<\/a>/);
    assert.doesNotMatch(html, /<script|href="javascript/);
    assert.match(html, /&lt;script&gt;/);
    assert.equal(emailText("**Hi** _there_, [Book](https://x.example/b)"), "Hi there, Book (https://x.example/b)");
    assert.equal(emailText("snake_case_words stay"), "snake_case_words stay");
  });

  test("render keeps placeholders without a value for previews only", () => {
    assert.equal(render("Hi {{first_name}} {{website}}", { first_name: "A" }).text, "Hi A ");
    assert.equal(render("Hi {{first_name}} {{website}}", { first_name: "A" }, true).text, "Hi A {{website}}");
  });
});

describe("draft and published templates", () => {
  test("a draft is saved, edited with its revision, and cannot be sent until published", async () => {
    const t = await createTenant("TplDraft");
    const c = await customer(t);
    const draft = ok(await call(t, "POST", T(t), { ...content({ name: "Welcome" }), publish: false }), "draft");
    assert.equal(draft.status, "DRAFT");
    assert.equal(draft.publishedVersion, 0);
    assert.equal(draft.stage, "INTRODUCTION");
    assert.equal(draft.aiInstructions, "Keep it under 80 words.");
    assert.equal((await send(t, c, draft.id)).body.code, "TEMPLATE_NOT_PUBLISHED");
    assert.ok(!ok(await call(t, "GET", `${T(t)}?sendable=true`), "sendable").some((x: any) => x.id === draft.id));
    assert.ok(ok(await call(t, "GET", T(t)), "all").some((x: any) => x.id === draft.id));

    const edited = ok(await call(t, "PUT", T(t, `/${draft.id}`), { ...content({ name: "Welcome", body: "Hi {{first_name}}, welcome!" }), basedOn: 1 }), "edit");
    assert.equal(edited.body, "Hi {{first_name}}, welcome!", "a draft changes in place");
    assert.equal(edited.revision, 2);
    assert.equal((await call(t, "PUT", T(t, `/${draft.id}`), { ...content({ name: "Welcome" }), basedOn: 1 })).body.code, "TEMPLATE_CHANGED");
    assert.equal((await call(t, "POST", T(t, `/${draft.id}/publish`), { basedOn: 1 })).status, 409, "publish what you saw");

    const published = ok(await call(t, "POST", T(t, `/${draft.id}/publish`), { basedOn: 2 }), "publish");
    assert.equal(published.status, "PUBLISHED");
    assert.equal(published.publishedVersion, 1);
    assert.ok(published.publishedAt);
    assert.equal((await call(t, "POST", T(t, `/${draft.id}/publish`), { basedOn: published.revision })).body.code, "TEMPLATE_PUBLISHED");
    ok(await send(t, c, draft.id), "now it sends");
    assert.equal((await lastMessage(t, draft.id)).body, "Hi Asha, welcome!");
  });

  test("edits to a published template wait in its draft; sending keeps the published text until the next publish", async () => {
    const t = await createTenant("TplPublished");
    const c = await customer(t);
    const tpl = ok(await call(t, "POST", T(t), content({ name: "Follow up", stage: "FOLLOW_UP", body: "Version one for {{first_name}}" })), "published at once (as before)");
    assert.equal(tpl.status, "PUBLISHED");
    const edited = ok(await call(t, "PUT", T(t, `/${tpl.id}`), { ...content({ name: "Follow up", stage: "CLOSING", body: "Version two for {{first_name}}" }), basedOn: tpl.revision }), "edit");
    assert.equal(edited.body, "Version one for {{first_name}}", "published text unchanged");
    assert.equal(edited.draft.body, "Version two for {{first_name}}");
    assert.equal(edited.draft.stage, "CLOSING");
    ok(await send(t, c, tpl.id), "send");
    assert.equal((await lastMessage(t, tpl.id)).body, "Version one for Asha");

    assert.equal((await call(t, "PUT", T(t, `/${tpl.id}`), { ...content({ name: "Follow up", channel: "SMS", body: "x" }), basedOn: edited.revision })).body.code, "TEMPLATE_CHANNEL_LOCKED");
    const discarded = ok(await call(t, "POST", T(t, `/${tpl.id}/discard`), { basedOn: edited.revision }), "discard");
    assert.equal(discarded.draft, null);
    assert.equal((await call(t, "POST", T(t, `/${tpl.id}/discard`), { basedOn: discarded.revision })).body.code, "TEMPLATE_NO_DRAFT");

    const again = ok(await call(t, "PUT", T(t, `/${tpl.id}`), { ...content({ name: "Follow up", body: "Version two for {{first_name}}" }), basedOn: discarded.revision }), "edit again");
    const v2 = ok(await call(t, "POST", T(t, `/${tpl.id}/publish`), { basedOn: again.revision }), "publish");
    assert.equal(v2.publishedVersion, 2);
    assert.equal(v2.draft, null);
    ok(await send(t, c, tpl.id), "send again");
    assert.equal((await lastMessage(t, tpl.id)).body, "Version two for Asha");
    const actions = (await runAsSystem(() => prisma.auditLog.findMany({ where: { organisationId: t.organisationId, objectId: tpl.id, action: { startsWith: "template." } }, select: { action: true } }))).map((a) => a.action).sort();
    assert.deepEqual(actions, ["template.created", "template.draft_discarded", "template.published", "template.updated", "template.updated"]);
  });

  test("publishing waits while a campaign is sending the template", async () => {
    const t = await createTenant("TplInUse");
    const tpl = ok(await call(t, "POST", T(t), content({ name: "Campaign text" })), "template");
    await runForTenant(t.organisationId, () => prisma.campaign.create({ data: { organisationId: t.organisationId, name: "Running", channel: "EMAIL", templateId: tpl.id, status: "SENDING" } }));
    const edited = ok(await call(t, "PUT", T(t, `/${tpl.id}`), { ...content({ name: "Campaign text", body: "Changed" }), basedOn: tpl.revision }), "edit");
    assert.equal((await call(t, "POST", T(t, `/${tpl.id}/publish`), { basedOn: edited.revision })).body.code, "TEMPLATE_IN_USE");
  });

  test("duplicate makes a draft copy with a free name; delete archives and frees the name", async () => {
    const t = await createTenant("TplCopy");
    const tpl = ok(await call(t, "POST", T(t), content({ name: "Offer" })), "template");
    ok(await call(t, "PUT", T(t, `/${tpl.id}`), { ...content({ name: "Offer", body: "Unpublished edit" }), basedOn: tpl.revision }), "edit");
    const copy = ok(await call(t, "POST", T(t, `/${tpl.id}/duplicate`)), "copy");
    assert.equal(copy.name, "Copy of Offer");
    assert.equal(copy.status, "DRAFT");
    assert.equal(copy.body, "Unpublished edit", "copies what the editor shows");
    assert.equal(ok(await call(t, "POST", T(t, `/${tpl.id}/duplicate`)), "second copy").name, "Copy of Offer (2)");
    assert.equal((await call(t, "POST", T(t), content({ name: "Offer" }))).body.code, "TEMPLATE_NAME_TAKEN");
    assert.equal((await call(t, "DELETE", T(t, `/${tpl.id}`))).status, 204);
    assert.equal((await call(t, "GET", T(t, `/${tpl.id}`))).status, 404);
    ok(await call(t, "POST", T(t), content({ name: "Offer" })), "the name is free again");
    assert.equal((await call(t, "DELETE", T(t, `/${tpl.id}`))).status, 404, "already deleted");
  });
});

describe("LinkedIn messages and call scripts", () => {
  test("are saved and previewed for a customer, never sent or used in a campaign", async () => {
    const t = await createTenant("TplManual");
    const c = await customer(t, { companyName: "Rao Traders" });
    const linkedin = ok(await call(t, "POST", T(t), content({ name: "LinkedIn hello", channel: "LINKEDIN", stage: "ICEBREAKER", subject: "ignored", body: "Hi {{first_name}}, I saw {{company_name}} is growing." })), "LinkedIn");
    assert.equal(linkedin.subject, null);
    const script = ok(await call(t, "POST", T(t), content({ name: "Discovery call", channel: "CALL", body: "Hello {{customer_name}}, this is {{business_name}}." })), "call script");
    assert.equal((await call(t, "POST", T(t), content({ name: "Bold LinkedIn", channel: "LINKEDIN", richText: true }))).body.code, "TEMPLATE_INVALID");
    assert.equal((await send(t, c, linkedin.id)).body.code, "TEMPLATE_NOT_SENDABLE");
    await emailOn(t);
    assert.equal((await call(t, "POST", `/organisations/${t.organisationId}/campaigns`, { name: "No", templateId: script.id })).body.code, "TEMPLATE_NOT_SENDABLE");
    const sendable = ok(await call(t, "GET", `${T(t)}?sendable=true`), "sendable list");
    assert.ok(!sendable.some((x: any) => [linkedin.id, script.id].includes(x.id)));

    const preview = ok(await call(t, "POST", T(t, "/preview"), { channel: "LINKEDIN", body: linkedin.body, customerId: c }), "preview");
    assert.equal(preview.text, "Hi Asha, I saw Rao Traders is growing.");
    assert.equal(preview.copyOnly, true);
    assert.deepEqual(preview.missing, []);
    assert.equal(await runAsSystem(() => prisma.message.count({ where: { organisationId: t.organisationId } })), 0, "nothing is sent or recorded");
  });
});

describe("placeholders from the customer and the product", () => {
  test("company_name and appointment_date come from the customer; a customer without them is not sent to", async () => {
    const t = await createTenant("TplVars");
    const tpl = ok(await call(t, "POST", T(t), content({ name: "Reminder", body: "Hi {{customer_name}} of {{company_name}}, see you {{appointment_date}}." })), "template");
    const bare = await customer(t);
    const blocked = ok(await send(t, bare, tpl.id), "queued as blocked");
    assert.equal(blocked.status, "BLOCKED");
    assert.equal(blocked.blockedReason, "No company name for this customer");

    const full = await customer(t, { companyName: "Rao Traders" });
    assert.equal(ok(await send(t, full, tpl.id), "no appointment").blockedReason, "No upcoming appointment for this customer");
    await runForTenant(t.organisationId, async () => {
      await prisma.appointment.create({ data: { organisationId: t.organisationId, customerId: full, title: "Past", startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() - 82_800_000) } });
      await prisma.appointment.create({ data: { organisationId: t.organisationId, customerId: full, title: "Cancelled", status: "CANCELLED", startsAt: new Date(Date.now() + 3_600_000), endsAt: new Date(Date.now() + 7_200_000) } });
      await prisma.appointment.create({ data: { organisationId: t.organisationId, customerId: full, title: "Next", startsAt: new Date("2031-03-04T10:30:00Z"), endsAt: new Date("2031-03-04T11:00:00Z") } });
      await prisma.appointment.create({ data: { organisationId: t.organisationId, customerId: full, title: "Later", startsAt: new Date("2031-05-01T10:30:00Z"), endsAt: new Date("2031-05-01T11:00:00Z") } });
    });
    const message = ok(await send(t, full, tpl.id), "send");
    assert.notEqual(message.status, "BLOCKED");
    assert.equal(message.body, "Hi Asha Rao of Rao Traders, see you Tue, 4 Mar, 4:00 pm.", "the next one, in the organisation's time zone");

    // The campaign preview counts customers the template cannot reach.
    await emailOn(t);
    const audience = ok(await call(t, "POST", `/organisations/${t.organisationId}/campaigns/preview`, { templateId: tpl.id }), "audience");
    assert.ok(audience.skipped.some((s: any) => s.reason === "No company name for this customer"));
  });

  test("product_name needs a product, named from the published Company knowledge", async () => {
    const t = await createTenant("TplProduct");
    const k = `/organisations/${t.organisationId}/knowledge`;
    assert.equal((await call(t, "POST", T(t), content({ name: "About it", body: "Ask me about {{product_name}}" }))).body.code, "TEMPLATE_INVALID");
    const view = ok(await call(t, "POST", `${k}/products`, { name: "Office fit-out" }), "product");
    const productId = view.products[0].id;
    const tpl = ok(await call(t, "POST", T(t), content({ name: "About it", body: "Ask me about {{product_name}}", productId })), "template");
    const c = await customer(t);
    assert.equal((await send(t, c, tpl.id)).body.code, "KNOWLEDGE_MISSING", "the product is not published yet");
    const preview = ok(await call(t, "POST", T(t, "/preview"), { channel: "EMAIL", body: tpl.body, productId }), "preview");
    assert.equal(preview.text, "Ask me about {{product_name}}");
    assert.match(preview.missing.join(), /published Company knowledge/);
    ok(await call(t, "POST", `${k}/publish`, { basedOn: view.revision }), "publish knowledge");
    assert.equal(ok(await send(t, c, tpl.id), "send").body, "Ask me about Office fit-out");
  });
});

describe("email formatting end to end", () => {
  test("a rich-text email is sent with an HTML part; the stored message is plain text", async () => {
    const t = await createTenant("TplRich");
    await emailOn(t);
    const c = await customer(t, { fullName: "Asha <b>Rao</b>" });
    const tpl = ok(await call(t, "POST", T(t), content({ name: "Rich", richText: true, body: "Hi **{{first_name}}**,\n\n- Fixed price\n- Four weeks\n\n[Book a call](https://x.example/book)" })), "template");
    const queued = ok(await send(t, c, tpl.id), "queue");
    assert.equal(queued.status, "QUEUED");
    sent.length = 0;
    await runForTenant(t.organisationId, () => workerApp.get(MessagingService).sendQueuedMessage(queued.id));
    const req = sent.at(-1)!;
    assert.match(req.html!, /<strong>Asha<\/strong>/);
    assert.match(req.html!, /<a href="https:\/\/x\.example\/book">Book a call<\/a>/);
    assert.equal(req.body, "Hi Asha,\n\n- Fixed price\n- Four weeks\n\nBook a call (https://x.example/book)");
    assert.equal((await lastMessage(t, tpl.id)).body, req.body);
    assert.equal((await lastMessage(t, tpl.id)).status, "SENT");

    const plainTpl = ok(await call(t, "POST", T(t), content({ name: "Plain", body: "Hi **{{first_name}}**" })), "plain");
    const plain = ok(await send(t, c, plainTpl.id), "queue plain");
    await runForTenant(t.organisationId, () => workerApp.get(MessagingService).sendQueuedMessage(plain.id));
    assert.equal(sent.at(-1)!.html, undefined, "templates without formatting send exactly as before");
    assert.equal(sent.at(-1)!.body, "Hi **Asha**");
  });
});

describe("who can do what", () => {
  test("members preview but cannot change templates; another organisation reaches none of them", async () => {
    const t = await createTenant("TplWho");
    const tpl = ok(await call(t, "POST", T(t), content({ name: "Mine" })), "template");
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    ok(await call(agent, "GET", T(t, `/${tpl.id}`)), "members read");
    ok(await call(agent, "POST", T(t, "/preview"), { channel: "EMAIL", body: "Hi {{first_name}}" }), "members preview");
    for (const [method, path, body] of [["POST", "", content()], ["PUT", `/${tpl.id}`, { ...content(), basedOn: 1 }], ["POST", `/${tpl.id}/publish`, { basedOn: 1 }],
      ["POST", `/${tpl.id}/discard`, { basedOn: 1 }], ["POST", `/${tpl.id}/duplicate`, undefined], ["DELETE", `/${tpl.id}`, undefined]] as const) {
      assert.equal((await call(agent, method, T(t, path), body)).status, 403, `${method} ${path}`);
    }

    const other = await createTenant("TplOther");
    assert.equal((await call(other, "GET", T(t, `/${tpl.id}`))).status, 403, "another organisation's route");
    for (const [method, path, body] of [["GET", `/${tpl.id}`, undefined], ["PUT", `/${tpl.id}`, { ...content({ name: "Hijacked" }), basedOn: 1 }], ["POST", `/${tpl.id}/publish`, { basedOn: 1 }],
      ["POST", `/${tpl.id}/duplicate`, undefined], ["DELETE", `/${tpl.id}`, undefined]] as const) {
      assert.equal((await call(other, method, T(other, path), body)).status, 404, `own route, other's id: ${method} ${path}`);
    }
    const c = await customer(t);
    assert.equal((await call(other, "POST", T(other, "/preview"), { channel: "EMAIL", body: "Hi {{first_name}}", customerId: c })).status, 404, "another organisation's customer");
    assert.equal((await call(t, "GET", T(t, "/not-an-id"))).status, 400);
    const still = await runAsSystem(() => prisma.messageTemplate.findUniqueOrThrow({ where: { id: tpl.id } }));
    assert.equal(still.name, "Mine");
    assert.equal(still.archivedAt, null);
  });
});
