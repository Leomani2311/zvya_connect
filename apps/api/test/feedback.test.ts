// Customer feedback after a close: settings, scheduling on each trigger, the send sweep (delay, undone
// closes, cooldown, no email), the one-time link (stored copy redacted, token dropped after sending),
// answers (low rating follow-up, review link, once only, expiry), reporting, permissions and isolation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { AuditService } from "../src/modules/core/audit.service.js";
import { DatabaseService } from "../src/modules/core/database.service.js";
import { sendDueFeedback } from "../src/modules/feedback/feedback.js";
import { MessagingService } from "../src/modules/messaging/messaging.service.js";
import type { SendRequest } from "../src/modules/messaging/providers.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.78.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;

type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string } | null, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, { method, headers: { ...(who ? { cookie: who.cookie } : {}), [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}
function ok(result: Result) { assert.ok(result.status >= 200 && result.status < 300, `${result.status} ${result.text}`); return result.body; }
const o = (t: Tenant, rest: string) => `/organisations/${t.organisationId}${rest}`;

// Sending goes through the real MessagingService with a fake email provider.
const outbox: SendRequest[] = [];
const messaging = new MessagingService(new DatabaseService(), new AuditService(new DatabaseService()), {
  email: async (_s, req) => { outbox.push(req); return { providerMessageId: `fake-${outbox.length}` }; },
  sms: async () => { throw new Error("no sms"); }, whatsapp: async () => { throw new Error("no whatsapp"); },
});
const HOUR = 3_600_000;
/** Runs the sweep as if `hoursLater` had passed, then sends whatever it queued. */
async function sweep(t: Tenant, hoursLater: number) {
  const handled = await sendDueFeedback(messaging, new Date(Date.now() + hoursLater * HOUR), [t.organisationId]);
  const queued = await runAsSystem(() => prisma.message.findMany({ where: { organisationId: t.organisationId, status: "QUEUED" }, select: { id: true } }));
  for (const m of queued) await runForTenant(t.organisationId, () => messaging.sendQueuedMessage(m.id));
  return handled;
}
const requests = (t: Tenant) => runAsSystem(() => prisma.feedbackRequest.findMany({ where: { organisationId: t.organisationId }, orderBy: { createdAt: "asc" } }));
const linkIn = (req: SendRequest) => { const m = /\/feedback\?id=([0-9a-f-]{36})&t=([A-Za-z0-9_%-]+)/.exec(req.body); assert.ok(m, "the email carries the link"); return { id: m[1]!, t: decodeURIComponent(m[2]!) }; };

async function setUp(label: string, overrides: Record<string, unknown> = {}) {
  const t = await createTenant(label);
  await runForTenant(t.organisationId, () => prisma.channelConfig.upsert({
    where: { organisationId_channel: { organisationId: t.organisationId, channel: "EMAIL" } },
    create: { organisationId: t.organisationId, channel: "EMAIL", provider: "SES", sender: "team@example.test", active: true }, update: { active: true },
  }));
  const template = ok(await call(t, "POST", o(t, "/feedback/template")));
  const settings = ok(await call(t, "PUT", o(t, "/feedback/settings"), { enabled: true, templateId: template.id, leadWon: true, leadWonDelayHours: 24, appointmentCompleted: true, appointmentDelayHours: 2, leadLost: false, leadLostDelayHours: 24, followUpDone: true, followUpDelayHours: 1, cooldownDays: 30, lowRatingMax: 3, reviewUrl: "https://g.page/r/example/review", ...overrides }));
  return { t, template, settings };
}
async function lead(t: Tenant, email: string | null = `c-${randomUUID().slice(0, 8)}@example.test`) {
  return ok(await call(t, "POST", o(t, "/leads/quick"), { fullName: "Meera Iyer", ...(email ? { email } : { phone: `+91 98${Math.floor(10_000_000 + Math.random() * 89_999_999)}` }), source: "Walk-in", assignedUserId: t.userId }));
}

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("customer feedback", () => {
  test("settings: a published email template with {{feedback_link}} is required; managers only", async () => {
    const t = await createTenant("fb-settings");
    const off = ok(await call(t, "GET", o(t, "/feedback/settings")));
    assert.equal(off.enabled, false); assert.equal(off.leadWon, true); assert.equal(off.leadLost, false);
    const none = await call(t, "PUT", o(t, "/feedback/settings"), { ...off, enabled: true });
    assert.equal(none.status, 400); assert.equal(none.body.code, "FEEDBACK_TEMPLATE_INVALID");
    const plain = await runForTenant(t.organisationId, () => prisma.messageTemplate.create({ data: { organisationId: t.organisationId, name: "Plain", channel: "EMAIL", purpose: "SERVICE", subject: "Hi", body: "Hi {{first_name}}", status: "PUBLISHED", publishedVersion: 1 } }));
    assert.equal((await call(t, "PUT", o(t, "/feedback/settings"), { ...off, enabled: true, templateId: plain.id })).body.code, "FEEDBACK_TEMPLATE_INVALID", "the template must carry the link");
    const template = ok(await call(t, "POST", o(t, "/feedback/template")));
    assert.equal(ok(await call(t, "POST", o(t, "/feedback/template"))).id, template.id, "added once");
    assert.equal((await call(t, "PUT", o(t, "/feedback/settings"), { ...off, enabled: true, templateId: template.id, reviewUrl: "http://insecure.example" })).body.code, "VALIDATION_ERROR");
    ok(await call(t, "PUT", o(t, "/feedback/settings"), { ...off, enabled: true, templateId: template.id }));

    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "PUT", o(t, "/feedback/settings"), { ...off, enabled: false })).status, 403);
    ok(await call(agent, "GET", o(t, "/feedback")));
    // A feedback template can't be sent by hand: the link only exists for a real request.
    const customer = ok(await call(t, "POST", o(t, "/customers"), { fullName: "Hand Send", email: `h-${randomUUID().slice(0, 6)}@example.test` }));
    await runForTenant(t.organisationId, () => prisma.channelConfig.create({ data: { organisationId: t.organisationId, channel: "EMAIL", provider: "SES", sender: "x@example.test", active: true } }));
    const manual = ok(await call(t, "POST", o(t, "/messages"), { customerId: customer.id, templateId: template.id }));
    assert.equal(manual.status, "BLOCKED"); assert.match(manual.blockedReason, /sent automatically/);
  });

  test("lead won: sent after the delay with a one-time link; a low rating becomes a follow-up", async () => {
    const { t } = await setUp("fb-won");
    const { lead: l, customer } = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${l.id}`), { status: "CONVERTED" }));
    let [r] = await requests(t);
    assert.equal(r!.trigger, "LEAD_WON"); assert.equal(r!.status, "SCHEDULED");
    assert.ok(Math.abs(r!.sendAt.getTime() - (Date.now() + 24 * HOUR)) < 60_000, "after the chosen delay");
    ok(await call(t, "PATCH", o(t, `/leads/${l.id}`), { status: "CONVERTED" }));
    assert.equal((await requests(t)).length, 1, "one request per lead");

    assert.equal(await sweep(t, 1), 0, "not yet due");
    const before = outbox.length;
    assert.equal(await sweep(t, 25), 1);
    assert.equal(outbox.length, before + 1);
    const email = outbox.at(-1)!;
    assert.equal(email.to, customer.email); assert.match(email.subject!, /How did we do/);
    const link = linkIn(email);
    [r] = await requests(t);
    assert.equal(r!.status, "SENT"); assert.equal(r!.tokenEnc, null, "the sealed token is dropped once sent"); assert.ok(r!.tokenHash && !r!.tokenHash.includes(link.t));
    const stored = await runAsSystem(() => prisma.message.findUniqueOrThrow({ where: { id: r!.messageId! } }));
    assert.equal(stored.status, "SENT"); assert.ok(stored.body.includes("[feedback link]") && !stored.body.includes(link.t), "the stored copy has no live link");

    const page = ok(await call(null, "GET", `/public/feedback/${link.id}?t=${encodeURIComponent(link.t)}`));
    assert.deepEqual({ state: page.state, firstName: page.firstName }, { state: "OPEN", firstName: "Meera" });
    assert.equal((await call(null, "GET", `/public/feedback/${link.id}?t=${"x".repeat(43)}`)).body.code, "FEEDBACK_LINK_INVALID");
    assert.equal((await call(null, "POST", `/public/feedback/${link.id}`, { t: link.t, rating: 6 })).body.code, "VALIDATION_ERROR");
    const answered = ok(await call(null, "POST", `/public/feedback/${link.id}`, { t: link.t, rating: 2, comment: "Waited too long" }));
    assert.equal(answered.reviewUrl, null, "no review link for a low rating");
    const again = await call(null, "POST", `/public/feedback/${link.id}`, { t: link.t, rating: 5 });
    assert.equal(again.status, 409); assert.equal(again.body.code, "FEEDBACK_ALREADY_ANSWERED");
    [r] = await requests(t);
    assert.equal(r!.rating, 2); assert.equal(r!.comment, "Waited too long"); assert.ok(r!.followUpTaskId);
    const task = await runAsSystem(() => prisma.followUpTask.findUniqueOrThrow({ where: { id: r!.followUpTaskId! } }));
    assert.equal(task.assignedUserId, t.userId); assert.equal(task.leadId, l.id); assert.match(task.title, /2-star feedback/);
    // Completing that follow-up doesn't ask for feedback again.
    ok(await call(t, "PATCH", o(t, `/tasks/${task.id}`), { status: "COMPLETED" }));
    assert.equal((await requests(t)).length, 1);

    const list = ok(await call(t, "GET", o(t, "/feedback")));
    assert.deepEqual({ sent: list.summary.sent, answered: list.summary.answered, average: list.summary.average }, { sent: 1, answered: 1, average: 2 });
    assert.equal(list.data[0].comment, "Waited too long"); assert.equal(list.data[0].customer.fullName, "Meera Iyer");
    assert.equal(ok(await call(t, "GET", o(t, "/feedback?rating=high"))).data.length, 0);
    assert.deepEqual(ok(await call(t, "GET", o(t, "/analytics/dashboard"))).newFeedback, { count: 1, low: 1 });
    const summary = ok(await call(t, "GET", o(t, "/reports/summary?days=30")));
    assert.deepEqual({ sent: summary.feedback.sent, answered: summary.feedback.answered, average: summary.feedback.average }, { sent: 1, answered: 1, average: 2 });
  });

  test("high rating shows the review link; links expire; each trigger follows its switch", async () => {
    const { t } = await setUp("fb-high");
    const { lead: l, customer } = await lead(t);
    const starts = new Date(Date.now() + 2 * HOUR);
    const appt = ok(await call(t, "POST", o(t, "/appointments"), { customerId: customer.id, title: "Consultation", startsAt: starts.toISOString(), durationMinutes: 30, allowOffShift: true }));
    ok(await call(t, "PATCH", o(t, `/appointments/${appt.id}`), { status: "COMPLETED" }));
    await sweep(t, 3);
    const link = linkIn(outbox.at(-1)!);
    assert.equal(ok(await call(null, "POST", `/public/feedback/${link.id}`, { t: link.t, rating: 5 })).reviewUrl, "https://g.page/r/example/review");
    assert.equal((await requests(t))[0]!.followUpTaskId, null);

    // Lost is off by default: nothing scheduled. Then the cooldown: a second close within 30 days is skipped.
    const other = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${other.lead.id}`), { status: "LOST" }));
    assert.equal((await requests(t)).length, 1, "lost leads aren't asked unless switched on");
    ok(await call(t, "PATCH", o(t, `/leads/${l.id}`), { status: "CONVERTED" }));
    await sweep(t, 25);
    const won = (await requests(t)).find((x) => x.leadId === l.id)!;
    assert.equal(won.status, "SKIPPED"); assert.match(won.skipReason!, /^Asked for feedback on/);

    // An expired link can't be answered.
    const { t: t2 } = await setUp("fb-expire", { cooldownDays: 0 });
    const x = await lead(t2);
    ok(await call(t2, "PATCH", o(t2, `/leads/${x.lead.id}`), { status: "CONVERTED" }));
    await sweep(t2, 25);
    const expiring = linkIn(outbox.at(-1)!);
    await runAsSystem(() => prisma.feedbackRequest.update({ where: { id: expiring.id }, data: { expiresAt: new Date(Date.now() - 1000) } }));
    assert.equal(ok(await call(null, "GET", `/public/feedback/${expiring.id}?t=${encodeURIComponent(expiring.t)}`)).state, "EXPIRED");
    const late = await call(null, "POST", `/public/feedback/${expiring.id}`, { t: expiring.t, rating: 4 });
    assert.equal(late.status, 410); assert.equal(late.body.code, "FEEDBACK_LINK_EXPIRED");
  });

  test("not sent: reopened, no email, spam, turned off; follow-up done is its own trigger", async () => {
    const { t, settings } = await setUp("fb-skip", { cooldownDays: 0, leadLost: true });
    const reopened = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${reopened.lead.id}`), { status: "CONVERTED" }));
    ok(await call(t, "PATCH", o(t, `/leads/${reopened.lead.id}`), { status: "OPEN" }));
    const noEmail = await lead(t, null);
    ok(await call(t, "PATCH", o(t, `/leads/${noEmail.lead.id}`), { status: "CONVERTED" }));
    const spam = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${spam.lead.id}`), { status: "LOST", lostReasonCode: "SPAM_OR_DUPLICATE" }));
    const task = ok(await call(t, "POST", o(t, "/tasks"), { title: "Check in", dueAt: new Date().toISOString(), customerId: reopened.customer.id }));
    ok(await call(t, "PATCH", o(t, `/tasks/${task.id}`), { status: "COMPLETED" }));
    const sent = outbox.length;
    await sweep(t, 25);
    const by = new Map((await requests(t)).map((r) => [r.leadId ?? r.taskId, r]));
    assert.equal(by.get(reopened.lead.id)!.skipReason, "The lead was reopened");
    assert.equal(by.get(noEmail.lead.id)!.skipReason, "No email address");
    assert.equal(by.get(spam.lead.id)!.skipReason, "Lost as spam or a duplicate");
    assert.equal(by.get(task.id)!.trigger, "FOLLOW_UP_DONE"); assert.equal(by.get(task.id)!.status, "SENT");
    assert.equal(outbox.length, sent + 1, "only the follow-up was emailed");

    const later = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${later.lead.id}`), { status: "CONVERTED" }));
    ok(await call(t, "PUT", o(t, "/feedback/settings"), { ...settings, enabled: false }));
    await sweep(t, 25);
    assert.equal((await requests(t)).find((r) => r.leadId === later.lead.id)!.skipReason, "Feedback requests were turned off");
    const after = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${after.lead.id}`), { status: "CONVERTED" }));
    assert.ok(!(await requests(t)).some((r) => r.leadId === after.lead.id), "nothing is scheduled while off");
  });

  test("other organisations and the feature switch", async () => {
    const { t, template } = await setUp("fb-iso");
    const { t: other } = await setUp("fb-other");
    const x = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${x.lead.id}`), { status: "CONVERTED" }));
    await sweep(t, 25);
    const link = linkIn(outbox.at(-1)!);
    assert.equal(ok(await call(other, "GET", o(other, "/feedback"))).summary.sent, 0, "another organisation sees none of it");
    assert.equal((await call(other, "GET", o(t, "/feedback"))).status, 403);
    assert.equal((await call(other, "PUT", o(other, "/feedback/settings"), { ...ok(await call(other, "GET", o(other, "/feedback/settings"))), templateId: template.id })).body.code, "FEEDBACK_TEMPLATE_INVALID", "another organisation's template can't be used");

    await runAsSystem(() => prisma.organisation.update({ where: { id: t.organisationId }, data: { featureOverrides: { customerFeedback: false } } }));
    assert.equal((await call(t, "GET", o(t, "/feedback"))).status, 403);
    assert.equal((await call(null, "GET", `/public/feedback/${link.id}?t=${encodeURIComponent(link.t)}`)).body.code, "FEEDBACK_LINK_INVALID");
    const y = await lead(t);
    ok(await call(t, "PATCH", o(t, `/leads/${y.lead.id}`), { status: "CONVERTED" }));
    assert.ok(!(await requests(t)).some((r) => r.leadId === y.lead.id), "nothing is scheduled while the feature is off");
  });
});
