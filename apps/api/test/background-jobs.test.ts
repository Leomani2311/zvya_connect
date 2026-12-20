// Phase 4: background jobs. Transactional outbox, duplicate delivery, crash mid-campaign, the consent
// gate at send time, the dead-letter queue, shutdown, and account emails.
//
// The queue is MemoryQueue (modules/jobs/transport.ts): an in-process stand-in with SQS's delivery
// rules (visibility timeout, receive count, maxReceiveCount → DLQ, redrive). Providers (SES, MSG91,
// WhatsApp) and the account-email sender are fakes. PostgreSQL, the outbox, row-level security, the
// relay and the worker are the real code. SQS itself is not exercised here (see docs/WORKER.md).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Module, type INestApplication, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { prisma, runAsSystem, runForTenant, runWithDbContext } from "@zyva/database";
import { createApp } from "../src/app.js";
import { EmailService } from "../src/modules/auth/email.service.js";
import { CoreModule } from "../src/modules/core/core.module.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { DatabaseService } from "../src/modules/core/database.service.js";
import { WebhooksService } from "../src/modules/core/webhooks.service.js";
import { EmailJobs } from "../src/modules/jobs/email-jobs.js";
import { OutboxRelay } from "../src/modules/jobs/relay.js";
import { JOB_QUEUE, WORKER_OPTIONS } from "../src/modules/jobs/tokens.js";
import { MemoryQueue } from "../src/modules/jobs/transport.js";
import { JobWorker, type WorkerOptions } from "../src/modules/jobs/worker.service.js";
import { MESSAGE_PROVIDERS, MessagingService, type Providers } from "../src/modules/messaging/messaging.service.js";
import type { SendRequest } from "../src/modules/messaging/providers.js";
import { cleanupTenants, createTenant, trackUser, type Tenant } from "./fixtures.js";

// ---------- Fakes ----------

/** Provider calls, in order. `hold` makes the next calls wait (or hang forever) to stand in for a crash. */
const sent: SendRequest[] = [];
let holdFrom = Infinity;
let holdMs: number | "forever" = 0;
const fakeSend = async (req: SendRequest) => {
  sent.push(req);
  if (sent.length >= holdFrom) {
    if (holdMs === "forever") await new Promise(() => undefined);
    else await new Promise((r) => setTimeout(r, holdMs as number));
  }
  return { providerMessageId: `fake-${randomUUID()}` };
};
const providers: Providers = { email: (_s, req) => fakeSend(req), sms: (_s, _c, req) => fakeSend(req), whatsapp: (_s, _c, req) => fakeSend(req) };

const accountEmails: Array<{ kind: string; to: string; token: string }> = [];
const fakeEmail = {
  isConfigured: () => true,
  assertConfigured: () => undefined,
  sendVerification: async (to: string, token: string) => { accountEmails.push({ kind: "verify", to, token }); },
  sendPasswordReset: async (to: string, token: string) => { accountEmails.push({ kind: "reset", to, token }); },
  sendInvitation: async (to: string, details: { token: string }) => { accountEmails.push({ kind: "invite", to, token: details.token }); },
};

const queue = new MemoryQueue(3);
const options: Partial<WorkerOptions> = { visibilitySeconds: 1, waitSeconds: 0, retryDelaySeconds: () => 0, heartbeatFile: "" };

@Module({
  imports: [CoreModule],
  providers: [
    { provide: JOB_QUEUE, useValue: queue },
    { provide: MESSAGE_PROVIDERS, useValue: providers },
    { provide: WORKER_OPTIONS, useValue: options },
    { provide: EmailService, useValue: fakeEmail },
    EmailJobs, MessagingService, OutboxRelay, JobWorker,
  ],
})
class TestWorkerModule {}

// ---------- Setup ----------

let app: INestApplication;
let workerApp: INestApplicationContext;
let worker: JobWorker;
let relay: OutboxRelay;
let baseUrl: string;
let a: Tenant;
let b: Tenant;
const saved: Record<string, string | undefined> = {};

async function call(cookie: string | null, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}
const org = (t: Tenant, path: string) => `/organisations/${t.organisationId}${path}`;

/** Publishes the outbox and runs jobs until nothing is left to do now. */
async function drain(rounds = 20) {
  for (let i = 0; i < rounds; i++) {
    const published = await relay.publishBatch(500);
    const ran = await worker.processNext(10);
    if (!published && !ran) return;
  }
}
const jobsOf = (organisationId: string, type?: string) => runAsSystem(() => prisma.outboxJob.findMany({ where: { organisationId, ...(type ? { type } : {}) }, orderBy: { createdAt: "asc" } }));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** EMAIL sending switched on, plus a service and a marketing template. */
async function setUpEmail(t: Tenant) {
  return runForTenant(t.organisationId, async () => {
    await prisma.channelConfig.upsert({
      where: { organisationId_channel: { organisationId: t.organisationId, channel: "EMAIL" } },
      create: { organisationId: t.organisationId, channel: "EMAIL", provider: "SES", sender: "clinic@example.test", active: true }, update: { active: true },
    });
    const tag = randomUUID().slice(0, 6);
    const service = await prisma.messageTemplate.create({ data: { organisationId: t.organisationId, name: `Service ${tag}`, channel: "EMAIL", purpose: "SERVICE", subject: "Hello", body: "Hi {{first_name}}" } });
    const marketing = await prisma.messageTemplate.create({ data: { organisationId: t.organisationId, name: `Offer ${tag}`, channel: "EMAIL", purpose: "MARKETING", subject: "Offer", body: "Hi {{first_name}}, from {{clinic_name}}" } });
    return { service, marketing };
  });
}

/** `count` customers from a source of their own, with marketing consent on email. */
async function audience(t: Tenant, count: number) {
  const source = `Test ${randomUUID().slice(0, 8)}`;
  const ids = await runForTenant(t.organisationId, async () => {
    const rows = Array.from({ length: count }, (_, i) => ({ id: randomUUID(), organisationId: t.organisationId, fullName: `Person${i} Test`, email: `p${i}-${randomUUID().slice(0, 6)}@example.test`, source }));
    await prisma.customer.createMany({ data: rows.map((r) => ({ ...r, emailNormalized: r.email })) });
    await prisma.consentRecord.createMany({ data: rows.map((r) => ({ organisationId: t.organisationId, customerId: r.id, channel: "EMAIL" as const, purpose: "Marketing messages", action: "GRANTED" as const, source: "Test", occurredAt: new Date(Date.now() - 60_000) })) });
    return rows.map((r) => r.id);
  });
  return { source, ids };
}

before(async () => {
  for (const k of ["NODE_ENV", "CAMPAIGN_LEASE_SECONDS", "CAMPAIGN_SEND_GAP_MS", "WEBHOOK_MAX_ATTEMPTS", "EMAIL_FROM"]) saved[k] = process.env[k];
  process.env.NODE_ENV = "development";
  process.env.CAMPAIGN_LEASE_SECONDS = "1";
  process.env.CAMPAIGN_SEND_GAP_MS = "0";
  [a, b] = await Promise.all([createTenant("Jobs A"), createTenant("Jobs B")]);
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  workerApp = await NestFactory.createApplicationContext(TestWorkerModule, { logger: ["error"], abortOnError: false });
  worker = workerApp.get(JobWorker);
  relay = workerApp.get(OutboxRelay);
  await drain(); // anything left in the outbox by earlier runs
});

after(async () => {
  await app?.close();
  await workerApp?.close();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await cleanupTenants();
  await prisma.$disconnect();
});

// ---------- Tests ----------

describe("transactional outbox", () => {
  test("a webhook job is written with the change, and not at all when the change fails", async () => {
    await runForTenant(a.organisationId, () => prisma.webhookEndpoint.create({ data: { organisationId: a.organisationId, url: "https://hooks.example.test/a", secretEnc: encryptSecret("webhook-secret", "whsec_test"), events: ["customer.created"], active: true } }));
    const before = (await jobsOf(a.organisationId, "webhook.deliver")).length;
    const email = `outbox-${randomUUID().slice(0, 8)}@example.test`;
    const created = await call(a.cookie, "POST", org(a, "/customers"), { fullName: "Outbox Person", email });
    assert.equal(created.status, 201);
    const jobs = await jobsOf(a.organisationId, "webhook.deliver");
    assert.equal(jobs.length, before + 1);
    const body = JSON.parse((jobs.at(-1)!.payload as { body: string }).body);
    assert.equal(body.type, "customer.created");
    assert.equal(body.data.customer.id, created.body.id);

    const duplicate = await call(a.cookie, "POST", org(a, "/customers"), { fullName: "Outbox Person", email });
    assert.equal(duplicate.status, 409);
    assert.equal((await jobsOf(a.organisationId, "webhook.deliver")).length, before + 1, "the rolled-back insert left no job");
    await runForTenant(a.organisationId, () => prisma.webhookEndpoint.updateMany({ where: { organisationId: a.organisationId }, data: { active: false } }));
    await drain(); // the endpoint is off now: the job completes without a delivery
    assert.ok((await jobsOf(a.organisationId, "webhook.deliver")).every((j) => j.completedAt));
  });

  test("another organisation cannot read a tenant's jobs", async () => {
    const seen = await runForTenant(b.organisationId, () => prisma.outboxJob.count({ where: { organisationId: a.organisationId } }));
    assert.equal(seen, 0);
    const own = await runForTenant(a.organisationId, () => prisma.outboxJob.count());
    assert.ok(own > 0);
  });

  test("the relay leaves jobs in the outbox when publishing fails, and publishes them later", async () => {
    const failing = new OutboxRelay(workerApp.get(DatabaseService), { name: "broken", send: async () => { throw new Error("SQS is down"); } } as never);
    const id = randomUUID();
    await runForTenant(a.organisationId, () => prisma.outboxJob.createMany({ data: [{ id, organisationId: a.organisationId, type: "message.send", payload: { messageId: randomUUID() } }] }));
    await failing.publishBatch(500);
    let row = await runAsSystem(() => prisma.outboxJob.findUniqueOrThrow({ where: { id } }));
    assert.equal(row.publishedAt, null);
    assert.ok(row.publishAttempts >= 1);
    assert.match(row.lastError ?? "", /SQS is down/);
    await drain();
    row = await runAsSystem(() => prisma.outboxJob.findUniqueOrThrow({ where: { id } }));
    assert.ok(row.publishedAt && row.completedAt, "published and run (the message does not exist, so nothing is sent)");
  });
});

describe("messages and campaigns", () => {
  test("a message delivered twice, even at the same time, is sent once", async () => {
    const { service } = await setUpEmail(a);
    const { ids } = await audience(a, 1);
    const queued = await call(a.cookie, "POST", org(a, "/messages"), { customerId: ids[0], templateId: service.id });
    assert.equal(queued.status, 201);
    assert.equal(queued.body.status, "QUEUED");
    const [job] = (await jobsOf(a.organisationId, "message.send")).filter((j) => (j.payload as { messageId: string }).messageId === queued.body.id);
    assert.ok(job);
    sent.length = 0;
    await relay.publishBatch(500);
    // SQS and the relay deliver at least once: put two more copies of the same job on the queue.
    const copy = queue.messages.find((m) => m.job.id === job.id)!.job;
    await queue.send([copy, copy]);
    const received = await queue.receive(10, 0, 1);
    await Promise.all(received.map((m) => worker.process(m)));
    await wait(1100); // a copy that found the job busy comes back after the visibility timeout
    await drain();
    assert.equal(sent.filter((s) => s.to === queued.body.toAddress).length, 1);
    const message = await runForTenant(a.organisationId, () => prisma.message.findUniqueOrThrow({ where: { id: queued.body.id } }));
    assert.equal(message.status, "SENT");
    assert.ok(queue.messages.every((m) => m.job.id !== job.id), "every copy was deleted from the queue");
  });

  test("a forged queue message cannot pick the organisation or the action", async () => {
    const before = sent.length;
    const message = await runForTenant(a.organisationId, () => prisma.message.findFirstOrThrow({ where: { organisationId: a.organisationId, status: "SENT" } }));
    await runForTenant(a.organisationId, () => prisma.message.update({ where: { id: message.id }, data: { status: "QUEUED", sendStartedAt: null } }));
    // No outbox row with this id: discarded. The payload and organisation in the queue message are never trusted.
    await queue.send([{ id: randomUUID(), type: "message.send", organisationId: b.organisationId, payload: { messageId: message.id } }]);
    await drain();
    assert.equal(sent.length, before);
    await runForTenant(a.organisationId, () => prisma.message.update({ where: { id: message.id }, data: { status: "SENT" } }));
  });

  test("a worker that dies mid-campaign is replaced, and nobody is messaged twice", async () => {
    const { marketing } = await setUpEmail(a);
    const { source, ids } = await audience(a, 30);
    sent.length = 0;
    holdFrom = 11; holdMs = "forever"; // the 11th provider call never returns: the process "dies" there
    const started = await call(a.cookie, "POST", org(a, "/campaigns"), { name: "Crash test", templateId: marketing.id, audience: { sources: [source] } });
    assert.equal(started.status, 201);
    assert.equal(started.body.status, "SENDING");
    await relay.publishBatch(500);
    const [first] = await queue.receive(1, 0, 1);
    assert.equal(first!.job.type, "campaign.run");
    void worker.process(first!); // never finishes
    for (let i = 0; i < 100 && sent.length < 11; i++) await wait(20);
    assert.equal(sent.length, 11);
    worker.simulateCrashForTests(); // its claims stop being renewed
    holdFrom = Infinity;
    await wait(1200); // job visibility, job lease and campaign lease all lapse
    await drain();

    const campaign = await runForTenant(a.organisationId, () => prisma.campaign.findUniqueOrThrow({ where: { id: started.body.id } }));
    assert.equal(campaign.status, "SENT");
    assert.equal(campaign.total, 30);
    assert.equal(campaign.sent, 29);
    assert.equal(campaign.failed, 1, "the message in flight at the crash is not sent again");
    assert.equal(campaign.leaseOwner, null);
    const recipients = sent.map((s) => s.to);
    assert.equal(recipients.length, 30, "29 completed sends plus the one interrupted call");
    assert.equal(new Set(recipients).size, 30, "no address was sent to twice");
    const messages = await runForTenant(a.organisationId, () => prisma.message.findMany({ where: { campaignId: campaign.id } }));
    assert.equal(messages.length, 30);
    assert.equal(new Set(messages.map((m) => m.customerId)).size, 30);
    assert.match(messages.find((m) => m.status === "FAILED")!.error ?? "", /interrupted/);
    assert.deepEqual(new Set(messages.map((m) => m.customerId)), new Set(ids));

    // Delivering the finished campaign's job again does nothing.
    const job = (await jobsOf(a.organisationId, "campaign.run")).find((j) => (j.payload as { campaignId: string }).campaignId === campaign.id)!;
    await queue.send([{ id: job.id, type: "campaign.run", organisationId: a.organisationId, payload: { campaignId: campaign.id } }]);
    await drain();
    assert.equal(sent.length, 30);
  });

  test("consent withdrawn after a campaign starts is respected at send time", async () => {
    const { marketing } = await setUpEmail(a);
    const { source, ids } = await audience(a, 3);
    const started = await call(a.cookie, "POST", org(a, "/campaigns"), { name: "Consent test", templateId: marketing.id, audience: { sources: [source] } });
    assert.equal(started.status, 201);
    const withdrawn = await call(a.cookie, "POST", org(a, `/customers/${ids[0]}/consents`), { channel: "EMAIL", purpose: "Marketing messages", action: "WITHDRAWN", source: "Phone call", occurredAt: new Date().toISOString() });
    assert.equal(withdrawn.status, 201);
    sent.length = 0;
    await drain();
    const campaign = await runForTenant(a.organisationId, () => prisma.campaign.findUniqueOrThrow({ where: { id: started.body.id } }));
    assert.equal(campaign.sent, 2);
    assert.equal(campaign.blocked, 1);
    const blocked = await runForTenant(a.organisationId, () => prisma.message.findFirstOrThrow({ where: { campaignId: campaign.id, customerId: ids[0] } }));
    assert.equal(blocked.status, "BLOCKED");
    assert.equal(sent.length, 2);
  });

  test("audiences are not capped, and the preview counts everyone", async () => {
    const { marketing } = await setUpEmail(b);
    const { source } = await audience(b, 1205); // more than one page of 1,000
    const preview = await call(b.cookie, "POST", org(b, "/campaigns/preview"), { templateId: marketing.id, audience: { sources: [source] } });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.matched, 1205);
    assert.equal(preview.body.eligible, 1205);
    assert.equal(preview.body.capped, false);
  });

  test("on shutdown a running campaign stops at a safe point and another worker finishes it", async () => {
    const { marketing } = await setUpEmail(a);
    const { source } = await audience(a, 12);
    sent.length = 0;
    holdFrom = 1; holdMs = 30;
    const started = await call(a.cookie, "POST", org(a, "/campaigns"), { name: "Shutdown test", templateId: marketing.id, audience: { sources: [source] } });
    await relay.publishBatch(500);
    const leaving = new JobWorker(workerApp.get(DatabaseService), queue, workerApp.get(MessagingService), workerApp.get(WebhooksService), workerApp.get(EmailJobs), options);
    const [message] = await queue.receive(1, 0, 1);
    const running = leaving.process(message!);
    for (let i = 0; i < 100 && sent.length < 3; i++) await wait(10);
    await leaving.stop(); // SIGTERM: the abort signal reaches the campaign loop
    await running;
    assert.equal(leaving.stats.yielded, 1);
    assert.ok(sent.length < 12, "stopped before the end");
    let campaign = await runForTenant(a.organisationId, () => prisma.campaign.findUniqueOrThrow({ where: { id: started.body.id } }));
    assert.equal(campaign.status, "SENDING");
    assert.equal(campaign.leaseOwner, null, "the campaign lease was released, so the next worker need not wait");
    holdFrom = Infinity;
    await drain(); // the job is visible again at once
    campaign = await runForTenant(a.organisationId, () => prisma.campaign.findUniqueOrThrow({ where: { id: started.body.id } }));
    assert.equal(campaign.status, "SENT");
    assert.equal(campaign.sent, 12);
    assert.equal(new Set(sent.map((s) => s.to)).size, 12);
    assert.equal(sent.length, 12);
  });
});

describe("dead-letter queue", () => {
  test("a job that keeps failing moves to the DLQ after maxReceiveCount, and runs again after a redrive", async () => {
    process.env.WEBHOOK_MAX_ATTEMPTS = "10"; // more than the queue allows, so the queue decides
    let answer = 500;
    const hits: Array<{ attempt: string; id: string }> = [];
    const server = createServer((req: IncomingMessage, res) => {
      let raw = ""; req.on("data", (c) => { raw += c; });
      req.on("end", () => { hits.push({ attempt: String(req.headers["x-zyva-attempt"]), id: JSON.parse(raw).id }); res.statusCode = answer; res.end(); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const endpoint = await runForTenant(b.organisationId, () => prisma.webhookEndpoint.create({ data: { organisationId: b.organisationId, url: `http://localhost:${port}/hook`, secretEnc: encryptSecret("webhook-secret", "whsec_test"), events: ["customer.created"], active: true } }));
      const created = await call(b.cookie, "POST", org(b, "/customers"), { fullName: "Dead Letter", email: `dlq-${randomUUID().slice(0, 8)}@example.test` });
      assert.equal(created.status, 201);
      await drain();
      assert.deepEqual(hits.map((h) => h.attempt), ["1", "2", "3"]);
      assert.equal(new Set(hits.map((h) => h.id)).size, 1, "every attempt carries the same event id");
      const [dead] = await queue.peek(10);
      assert.equal(dead?.job?.type, "webhook.deliver");
      const job = await runAsSystem(() => prisma.outboxJob.findUniqueOrThrow({ where: { id: dead!.job!.id } }));
      assert.equal(job.completedAt, null);
      assert.equal(job.attempts, 3);
      assert.match(job.lastError ?? "", /answered 500/);
      assert.equal((await runForTenant(b.organisationId, () => prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: endpoint.id } }))).lastStatus, 500);

      answer = 200; // the receiver is fixed
      assert.match(await queue.redrive(), /Moved 1/);
      await drain();
      assert.equal(hits.length, 4);
      assert.equal((await queue.peek(10)).length, 0);
      assert.ok((await runAsSystem(() => prisma.outboxJob.findUniqueOrThrow({ where: { id: job.id } }))).completedAt);
      const after = await runForTenant(b.organisationId, () => prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: endpoint.id } }));
      assert.equal(after.lastStatus, 200);
      assert.equal(after.failureCount, 0);
      await runForTenant(b.organisationId, () => prisma.webhookEndpoint.update({ where: { id: endpoint.id }, data: { active: false } }));
    } finally {
      server.close();
      delete process.env.WEBHOOK_MAX_ATTEMPTS;
    }
  });
});

describe("account emails", () => {
  test("a password reset email is queued with an encrypted token, and a superseded one is never sent", async () => {
    process.env.EMAIL_FROM = "no-reply@example.test";
    try {
      const email = `reset-${randomUUID().slice(0, 8)}@example.test`;
      const user = await runAsSystem(() => prisma.user.create({ data: { email, emailNormalized: email, fullName: "Reset Person", passwordHash: "x", emailVerifiedAt: new Date() } }));
      trackUser(user.id);
      assert.equal((await call(null, "POST", "/auth/forgot-password", { email })).status, 202);
      assert.equal((await call(null, "POST", "/auth/forgot-password", { email })).status, 202);
      const jobs = await runAsSystem(() => prisma.outboxJob.findMany({ where: { organisationId: null, type: "email.account" }, orderBy: { createdAt: "asc" } }));
      const mine = jobs.filter((j) => (j.payload as { userId: string }).userId === user.id);
      assert.equal(mine.length, 2);
      // A tenant context cannot read jobs that belong to no organisation.
      assert.equal(await runForTenant(a.organisationId, () => prisma.outboxJob.count({ where: { id: mine[0]!.id } })), 0);
      assert.equal(await runWithDbContext({}, () => prisma.outboxJob.count({ where: { id: mine[0]!.id } })), 0);
      accountEmails.length = 0;
      await drain();
      const toUser = accountEmails.filter((e) => e.to === email);
      assert.equal(toUser.length, 1, "only the newest link is sent");
      assert.equal(toUser[0]!.kind, "reset");
      assert.ok(!JSON.stringify(mine.map((j) => j.payload)).includes(toUser[0]!.token), "the token is not stored in clear");
    } finally {
      delete process.env.EMAIL_FROM;
    }
  });
});
