// WhatsApp Inbox: a number is verified with Meta before replies reach a workspace; customer messages
// land only in the verified owner's Inbox; staff read, reply (24-hour window, consent), assign and
// resolve; replies go out once through the worker. Other workspaces never see or touch a thread.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant, runWithDbContext } from "@zyva/database";
import { createApp } from "../src/app.js";
import { MessagingService, type Providers } from "../src/modules/messaging/messaging.service.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.82.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;
let messaging: MessagingService;
async function raw(who: Tenant, method: string, path: string, body?: unknown) {
  const r = await fetch(`${baseUrl}/organisations/${who.organisationId}${path}`, { method, headers: { cookie: who.cookie, [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined, text };
}
async function call(who: Tenant, method: string, path: string, body?: unknown) {
  const r = await raw(who, method, path, body);
  assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${r.text}`);
  return r.body;
}

// Meta, faked: tokens starting "good-" control every number; replies are recorded.
const sentTexts: Array<{ to: string; body: string }> = [];
let textFails = false;
const fakeMeta: Pick<Providers, "verifyWhatsApp" | "whatsappText"> = {
  verifyWhatsApp: async (_id, creds) => creds.accessToken.startsWith("good-"),
  whatsappText: async (_id, _creds, req) => { if (textFails) throw new Error("should not be called"); sentTexts.push(req); return { providerMessageId: `wamid.reply-${randomUUID()}` }; },
};

const runId = randomUUID().slice(0, 8);
const number = `pn-inbox-${runId}`;
let seq = 0;
const inbound = (from: string, body: string, name = "Meena Iyer", phoneNumberId = number) => ({ entry: [{ changes: [{ value: {
  metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: from, profile: { name } }],
  messages: [{ id: `wamid.in-${runId}-${++seq}`, from, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }],
} }] }] });
const handle = (payload: unknown) => runWithDbContext({}, () => messaging.handleWhatsAppWebhook(payload));
const phone = () => `9198${String(Math.floor(10_000_000 + Math.random() * 89_999_999))}`;
const token = (prefix: string) => `${prefix}-${"x".repeat(30)}`;

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  messaging = app.get(MessagingService);
  (messaging as { providers: Providers }).providers = { ...messaging.providers, ...fakeMeta };
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("WhatsApp number verification", () => {
  test("Meta must confirm the token controls the number; one workspace per number", async () => {
    const a = await createTenant("Inbox verify A");
    const b = await createTenant("Inbox verify B");
    const n = `pn-verify-${runId}`;
    const bad = await call(a, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: n, credentials: { accessToken: token("bad") } });
    assert.equal(bad.verified, false);
    assert.equal(bad.verifyError, "WHATSAPP_NUMBER_NOT_VERIFIED");

    const good = await call(a, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: n, credentials: { accessToken: token("good") } });
    assert.equal(good.verified, true);
    assert.equal(good.verifyError, undefined);
    // Saving again without changes keeps the verification, and the token is never returned.
    const again = await call(a, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: n });
    assert.equal(again.verified, true);
    assert.ok(!JSON.stringify(again).includes("good-"));

    // B saves the same number with a working token: saved, but not verified, as A holds it.
    const taken = await call(b, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: n, credentials: { accessToken: token("good") } });
    assert.equal(taken.verified, false);
    assert.equal(taken.verifyError, "WHATSAPP_NUMBER_IN_USE");

    // Changing the number checks again.
    const moved = await call(a, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: `${n}-2` });
    assert.equal(moved.verified, true);
    const channels = await call(a, "GET", "/messaging/channels");
    assert.equal(channels.find((c: { channel: string }) => c.channel === "WHATSAPP").verified, true);
  });

  test("only someone who can manage integrations saves a channel", async () => {
    const a = await createTenant("Inbox verify C");
    const sales = await createMember(a, "SALES_MANAGER");
    assert.equal((await raw(sales, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: `pn-c-${runId}`, credentials: { accessToken: token("good") } })).status, 403);
  });
});

describe("Inbox", () => {
  let a: Tenant, b: Tenant;
  before(async () => {
    a = await createTenant("Inbox A");
    b = await createTenant("Inbox B");
    await call(a, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: number, credentials: { accessToken: token("good") } });
    // B claims the same number but cannot verify it (A holds it).
    const claim = await call(b, "PUT", "/messaging/channels", { channel: "WHATSAPP", sender: number, credentials: { accessToken: token("good") } });
    assert.equal(claim.verified, false);
  });

  test("a customer's message reaches only the verified workspace, once, as a new customer", async () => {
    const from = phone();
    const payload = inbound(from, "Do you deliver on Sundays?");
    assert.deepEqual(await handle(payload), { applied: 1, duplicates: 0 });
    assert.deepEqual(await handle(payload), { applied: 0, duplicates: 1 }, "Meta's redelivery is ignored");

    const list = await call(a, "GET", "/inbox/conversations");
    const convo = list.data.find((c: { customer: { phone: string } }) => c.customer.phone === `+${from}`);
    assert.ok(convo, "A has the conversation");
    assert.equal(convo.customer.fullName, "Meena Iyer");
    assert.equal(convo.customer.source, "WhatsApp");
    assert.equal(convo.unreadCount, 1);
    assert.equal(convo.windowOpen, true);
    assert.equal(convo.last.body, "Do you deliver on Sundays?");
    assert.equal(convo.last.direction, "INBOUND");

    const bList = await call(b, "GET", "/inbox/conversations?status=OPEN");
    assert.ok(!bList.data.some((c: { customer: { phone: string } }) => c.customer.phone === `+${from}`), "B never sees it");
    const bCustomers = await runForTenant(b.organisationId, () => prisma.customer.count({ where: { organisationId: b.organisationId, phoneNormalized: from } }));
    assert.equal(bCustomers, 0);

    // B cannot open, reply to or change A's conversation.
    assert.equal((await raw(b, "GET", `/inbox/conversations/${convo.id}`)).status, 404);
    assert.equal((await raw(b, "POST", `/inbox/conversations/${convo.id}/messages`, { body: "Hi" })).status, 404);
    assert.equal((await raw(b, "PATCH", `/inbox/conversations/${convo.id}`, { status: "RESOLVED" })).status, 404);
    assert.equal((await raw(b, "POST", `/inbox/conversations/${convo.id}/read`)).status, 404);
  });

  test("an existing customer is matched by phone; a resolved conversation reopens", async () => {
    const from = phone();
    const customer = await call(a, "POST", "/customers", { fullName: "Arjun Rao", phone: `+${from}`, source: "Walk-in" });
    await handle(inbound(from, "Hello", "Someone Else"));
    const list = await call(a, "GET", `/inbox/conversations?q=${encodeURIComponent("Arjun")}`);
    assert.equal(list.data.length, 1);
    assert.equal(list.data[0].customer.id, customer.id, "matched, not duplicated");
    const id = list.data[0].id;
    await call(a, "PATCH", `/inbox/conversations/${id}`, { status: "RESOLVED" });
    assert.equal((await call(a, "GET", "/inbox/conversations?status=RESOLVED")).data.some((c: { id: string }) => c.id === id), true);
    await handle(inbound(from, "One more question"));
    const reopened = await call(a, "GET", `/inbox/conversations/${id}`);
    assert.equal(reopened.status, "OPEN");
    assert.equal(reopened.unreadCount, 2);
    assert.deepEqual(reopened.messages.map((m: { body: string }) => m.body), ["Hello", "One more question"]);
    await call(a, "POST", `/inbox/conversations/${id}/read`);
    assert.equal((await call(a, "GET", `/inbox/conversations/${id}`)).unreadCount, 0);
  });

  test("a number nobody verified keeps nothing", async () => {
    const stray = `pn-stray-${runId}`;
    await runForTenant(b.organisationId, () => prisma.channelConfig.update({ where: { organisationId_channel: { organisationId: b.organisationId, channel: "WHATSAPP" } }, data: { sender: stray } }));
    const from = phone();
    await handle(inbound(from, "Anyone there?", "Stray", stray));
    const kept = await runAsSystem(() => prisma.message.count({ where: { toAddress: `+${from}` } }));
    assert.equal(kept, 0);
  });

  test("reply: queued once, assigns the replier, and the worker sends it", async () => {
    const from = phone();
    await handle(inbound(from, "Can I book for 5pm?"));
    const id = (await call(a, "GET", `/inbox/conversations?q=${from.slice(-6)}`)).data[0].id;
    const sent = await call(a, "POST", `/inbox/conversations/${id}/messages`, { body: "Yes, 5pm works. See you then." });
    assert.equal(sent.status, "QUEUED");
    const convo = await call(a, "GET", `/inbox/conversations/${id}`);
    assert.equal(convo.assignedUser.id, a.userId, "replying takes an unassigned conversation");
    assert.equal(convo.messages.at(-1).direction, "OUTBOUND");
    const jobs = await runAsSystem(() => prisma.outboxJob.count({ where: { organisationId: a.organisationId, type: "message.send", payload: { path: ["messageId"], equals: sent.id } } }));
    assert.equal(jobs, 1);

    await runForTenant(a.organisationId, () => messaging.sendQueuedMessage(sent.id));
    await runForTenant(a.organisationId, () => messaging.sendQueuedMessage(sent.id));
    assert.equal(sentTexts.filter((t) => t.body === "Yes, 5pm works. See you then.").length, 1, "sent exactly once");
    const row = await runAsSystem(() => prisma.message.findUniqueOrThrow({ where: { id: sent.id } }));
    assert.equal(row.status, "SENT");
    assert.equal(row.toAddress, from);
  });

  test("reply refused: window closed, consent withdrawn, channel off, empty text", async () => {
    const from = phone();
    await handle(inbound(from, "Hi"));
    const convo = (await call(a, "GET", `/inbox/conversations?q=${from.slice(-6)}`)).data[0];
    assert.equal((await raw(a, "POST", `/inbox/conversations/${convo.id}/messages`, { body: "   " })).status, 400);

    await runForTenant(a.organisationId, () => prisma.consentRecord.create({ data: { organisationId: a.organisationId, customerId: convo.customer.id, channel: "WHATSAPP", purpose: "Messages", action: "WITHDRAWN", source: "Test", occurredAt: new Date() } }));
    const blocked = await raw(a, "POST", `/inbox/conversations/${convo.id}/messages`, { body: "Hello" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "MESSAGE_BLOCKED");
    assert.equal((await call(a, "GET", `/inbox/conversations/${convo.id}`)).canReply.ok, false);

    const other = phone();
    await handle(inbound(other, "Hi"));
    const c2 = (await call(a, "GET", `/inbox/conversations?q=${other.slice(-6)}`)).data[0];
    const queued = await call(a, "POST", `/inbox/conversations/${c2.id}/messages`, { body: "Queued before the window closed" });
    await runForTenant(a.organisationId, () => prisma.conversation.update({ where: { id: c2.id }, data: { lastInboundAt: new Date(Date.now() - 25 * 3600_000) } }));
    const closed = await raw(a, "POST", `/inbox/conversations/${c2.id}/messages`, { body: "Too late" });
    assert.equal(closed.status, 409);
    assert.equal(closed.body.code, "WHATSAPP_WINDOW_CLOSED");
    // A reply queued in time but sent after the window closed is not sent.
    textFails = true;
    try { await runForTenant(a.organisationId, () => messaging.sendQueuedMessage(queued.id)); } finally { textFails = false; }
    const late = await runAsSystem(() => prisma.message.findUniqueOrThrow({ where: { id: queued.id } }));
    assert.equal(late.status, "FAILED");
    assert.match(late.error ?? "", /24-hour/);

    await runForTenant(a.organisationId, () => prisma.conversation.update({ where: { id: c2.id }, data: { lastInboundAt: new Date() } }));
    await runForTenant(a.organisationId, () => prisma.channelConfig.update({ where: { organisationId_channel: { organisationId: a.organisationId, channel: "WHATSAPP" } }, data: { active: false } }));
    try {
      const off = await raw(a, "POST", `/inbox/conversations/${c2.id}/messages`, { body: "Hello" });
      assert.equal(off.status, 409);
      assert.equal(off.body.code, "CHANNEL_NOT_SET_UP");
    } finally {
      await runForTenant(a.organisationId, () => prisma.channelConfig.update({ where: { organisationId_channel: { organisationId: a.organisationId, channel: "WHATSAPP" } }, data: { active: true } }));
    }
  });

  test("assign to members only; views, counts; roles and the messaging feature", async () => {
    const from = phone();
    await handle(inbound(from, "Price list please"));
    const id = (await call(a, "GET", `/inbox/conversations?q=${from.slice(-6)}`)).data[0].id;
    const member = await createMember(a, "SUPPORT_EXECUTIVE");
    const outsider = await createTenant("Inbox outsider");

    const bad = await raw(a, "PATCH", `/inbox/conversations/${id}`, { assignedUserId: outsider.userId });
    assert.equal(bad.status, 409);
    assert.equal(bad.body.code, "ASSIGNEE_NOT_MEMBER");
    assert.equal((await raw(a, "PATCH", `/inbox/conversations/${id}`, {})).status, 400);

    const unassignedBefore = (await call(a, "GET", "/inbox/counts")).unassigned;
    await call(a, "PATCH", `/inbox/conversations/${id}`, { assignedUserId: member.userId });
    assert.equal((await call(a, "GET", "/inbox/counts")).unassigned, unassignedBefore - 1);
    const mine = await call(member, "GET", "/inbox/conversations?view=mine");
    assert.deepEqual(mine.data.map((c: { id: string }) => c.id), [id]);
    assert.equal((await call(member, "GET", "/inbox/counts")).mine, 1);
    const audit = await runForTenant(a.organisationId, () => prisma.auditLog.count({ where: { organisationId: a.organisationId, action: "conversation.assigned", objectId: id } }));
    assert.equal(audit, 1);

    // The support executive can reply; an analyst can read but not reply or resolve.
    assert.equal((await raw(member, "POST", `/inbox/conversations/${id}/messages`, { body: "Sending it now" })).status, 201);
    const analyst = await createMember(a, "ANALYST");
    assert.equal((await raw(analyst, "GET", `/inbox/conversations/${id}`)).status, 200);
    assert.equal((await raw(analyst, "POST", `/inbox/conversations/${id}/messages`, { body: "Hi" })).status, 403);
    assert.equal((await raw(analyst, "PATCH", `/inbox/conversations/${id}`, { status: "RESOLVED" })).status, 403);

    // With messaging switched off for the workspace, the Inbox is closed on the server.
    await runAsSystem(() => prisma.organisation.update({ where: { id: a.organisationId }, data: { featureOverrides: { messaging: false } } }));
    try {
      assert.equal((await raw(a, "GET", "/inbox/conversations")).status, 403);
      assert.equal((await raw(a, "POST", `/inbox/conversations/${id}/messages`, { body: "Hi" })).status, 403);
    } finally {
      await runAsSystem(() => prisma.organisation.update({ where: { id: a.organisationId }, data: { featureOverrides: {} } }));
    }
    assert.equal((await raw(a, "GET", "/inbox/conversations/not-a-uuid")).status, 400);
  });
});
