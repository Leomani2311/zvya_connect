// Phase 1B-ii and 1B-iii: WhatsApp webhook atomicity and status order, webhook SSRF protection,
// duplicate contacts, export auditing, the AI quota, the SQL funnel, rate limiting and body limits.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant, runWithDbContext } from "@zyva/database";
import { createApp } from "../src/app.js";
import { clientIp } from "../src/modules/core/throttle.js";
import { assertSafeWebhookUrl, createSafeLookup, isPrivateAddress, postWebhook } from "../src/modules/core/webhooks.service.js";
import { MessagingService } from "../src/modules/messaging/messaging.service.js";
import { cleanupTenants, createTenant, type Tenant } from "./fixtures.js";

let app: INestApplication;
let baseUrl: string;
let a: Tenant;
const runId = randomUUID().slice(0, 8);

type Result = { status: number; body: any; text: string; headers: Headers };
async function call(cookie: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
const org = (path: string) => `/organisations/${a.organisationId}${path}`;
const phone = () => `98${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;

before(async () => {
  a = await createTenant("Integrations");
  process.env.NODE_ENV = "development";
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await app?.close();
  // Deduplication rows of provider events are not tied to an organisation.
  await runAsSystem(() => prisma.integrationEvent.deleteMany({ where: { providerEventId: { contains: `t${runId}` } } }));
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("webhook addresses (SSRF)", () => {
  test("every non-public address is refused, including IPv6 forms that embed IPv4", () => {
    const blocked = [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "192.0.0.8", "198.18.0.1", "198.19.255.255", "192.0.2.1", "224.0.0.1", "255.255.255.255", "240.0.0.1",
      "::1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b:1::1",
      "2002:7f00:1::", "2001::1", "2001:db8::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "fec0::1", "ff02::1", "fe80::1%eth0",
      "not-an-ip",
    ];
    const allowed = ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "198.20.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e"];
    assert.deepEqual(blocked.filter((ip) => !isPrivateAddress(ip)), [], "must be blocked");
    assert.deepEqual(allowed.filter(isPrivateAddress), [], "must be allowed");
  });

  test("the connection is pinned: a host resolving to any private address is refused at connect time", async () => {
    const lookupWith = (addresses: Array<{ address: string; family: number }>) => new Promise<unknown>((resolve) => {
      createSafeLookup(async () => addresses)("hooks.example.com", { all: true }, (error, result) => resolve(error ?? result));
    });
    assert.equal(((await lookupWith([{ address: "93.184.216.34", family: 4 }, { address: "::ffff:10.0.0.1", family: 6 }])) as NodeJS.ErrnoException).code, "EADDRNOTPUBLIC");
    assert.deepEqual(await lookupWith([{ address: "93.184.216.34", family: 4 }]), [{ address: "93.184.216.34", family: 4 }]);
    await assert.rejects(assertSafeWebhookUrl("https://hooks.example.com/x", async () => [{ address: "169.254.169.254", family: 4 }]), /public internet address/);
  });

  test("delivery refuses private targets even when DNS changes after the endpoint was saved", async () => {
    // A receiver on this machine stands in for an internal service.
    let hits = 0;
    const internal = createServer((_req, res) => { hits++; res.end("ok"); });
    await new Promise<void>((r) => internal.listen(0, "127.0.0.1", r));
    const port = (internal.address() as AddressInfo).port;
    const saved = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      // Saved while the name pointed to a public address; it now resolves to 127.0.0.1 (DNS rebinding).
      await assertSafeWebhookUrl(`https://rebind.example.com:${port}/hook`, async () => [{ address: "93.184.216.34", family: 4 }]);
      await assert.rejects(postWebhook(`https://rebind.example.com:${port}/hook`, {}, "{}", { resolve: async () => [{ address: "127.0.0.1", family: 4 }] }), /non-public/);
      await assert.rejects(postWebhook(`https://[::ffff:7f00:1]:${port}/hook`, {}, "{}"), /non-public/);
      await assert.rejects(postWebhook(`http://127.0.0.1:${port}/hook`, {}, "{}"), /https/);
      assert.equal(hits, 0, "nothing reached the internal service");
    } finally {
      process.env.NODE_ENV = saved;
      internal.close();
    }
  });
});

describe("WhatsApp webhooks", () => {
  let messaging: MessagingService;
  const phoneNumberId = `pn-t${runId}`;
  const stopPayload = (id: string, from: string) => ({ entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), text: { body: " STOP " } }] } }] }] });
  const statusPayload = (id: string, status: string) => ({ entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, statuses: [{ id, status }] } }] }] });
  const handle = (payload: unknown) => runWithDbContext({}, () => messaging.handleWhatsAppWebhook(payload));

  before(async () => {
    messaging = app.get(MessagingService);
    await runForTenant(a.organisationId, () => prisma.channelConfig.create({ data: { organisationId: a.organisationId, channel: "WHATSAPP", provider: "META_CLOUD", sender: phoneNumberId } }));
  });

  test("a STOP reply that fails half-way is applied in full when Meta retries, and only once", async () => {
    const digits = phone();
    const customer = await runForTenant(a.organisationId, () => prisma.customer.create({ data: { organisationId: a.organisationId, fullName: "Opt Out", phone: digits, phoneNormalized: `91${digits}`, source: "Test" } }));
    const payload = stopPayload(`wamid.t${runId}-stop`, `91${digits}`);
    const audit = (messaging as unknown as { audit: { record: (...args: unknown[]) => Promise<unknown> } }).audit;
    const original = audit.record;
    audit.record = async () => { throw new Error("database hiccup"); };
    try { await assert.rejects(handle(payload), /hiccup/); } finally { audit.record = original; }
    const withdrawals = () => runForTenant(a.organisationId, () => prisma.consentRecord.count({ where: { customerId: customer.id, action: "WITHDRAWN" } }));
    assert.equal(await withdrawals(), 0, "nothing was half-written");

    assert.deepEqual(await handle(payload), { applied: 1, duplicates: 0 }, "Meta's retry is applied");
    assert.deepEqual(await handle(payload), { applied: 0, duplicates: 1 }, "and never twice");
    assert.equal(await withdrawals(), 1);
  });

  test("delivery statuses only move forward", async () => {
    const customer = await runForTenant(a.organisationId, () => prisma.customer.create({ data: { organisationId: a.organisationId, fullName: "Status", source: "Test" } }));
    const message = (status: "SENT" | "DELIVERED") => runForTenant(a.organisationId, () => prisma.message.create({ data: {
      organisationId: a.organisationId, customerId: customer.id, channel: "WHATSAPP", purpose: "SERVICE", toAddress: "x", body: "x", status, providerMessageId: `wamid.t${runId}-${randomUUID()}` } }));
    const statusOf = (id: string) => runForTenant(a.organisationId, () => prisma.message.findUniqueOrThrow({ where: { id } })).then((m) => m.status);

    const first = await message("SENT");
    for (const s of ["read", "delivered", "sent", "failed"]) await handle(statusPayload(first.providerMessageId!, s));
    assert.equal(await statusOf(first.id), "READ", "late delivered/sent/failed after read are ignored");

    const second = await message("DELIVERED");
    await handle(statusPayload(second.providerMessageId!, "failed"));
    await handle(statusPayload(second.providerMessageId!, "delivered"));
    assert.equal(await statusOf(second.id), "FAILED", "failed is final");
  });

  test("a malformed payload is acknowledged and ignored", async () => {
    assert.deepEqual(await handle({ entry: [{ changes: [{ value: { statuses: "nope" } }] }] }), { applied: 0, duplicates: 0, ignored: true });
  });
});

describe("duplicate contacts", () => {
  test("parallel requests for the same phone create one customer", async () => {
    const digits = phone();
    const quick = await Promise.all(Array.from({ length: 4 }, (_, i) => call(a.cookie, "POST", org("/leads/quick"), { fullName: `Caller ${i}`, phone: digits, source: "Walk-in" })));
    assert.ok(quick.every((r) => r.status === 201), quick.map((r) => r.text).join("\n"));
    assert.equal(new Set(quick.map((r) => r.body.customer.id)).size, 1);

    const other = phone();
    const forms = await Promise.all(Array.from({ length: 3 }, () => call(a.cookie, "POST", org("/customers"), { fullName: "Form Twin", phone: other, source: "Walk-in" })));
    assert.deepEqual(forms.map((r) => r.status).sort(), [201, 409, 409]);
    const created = forms.find((r) => r.status === 201)!.body.id;
    assert.ok(forms.filter((r) => r.status === 409).every((r) => r.body.existingCustomerId === created));
  });
});

describe("customer export", () => {
  test("the export is audited before the file is sent", async () => {
    const response = await call(a.cookie, "GET", org("/customers/export"));
    assert.equal(response.status, 200);
    assert.match(response.text, /^﻿?Name,Phone,Email/); // fetch drops the BOM when decoding
    const rows = response.text.trim().split("\n").length - 1;
    const entry = await runForTenant(a.organisationId, () => prisma.auditLog.findFirst({ where: { organisationId: a.organisationId, action: "customer.exported" }, orderBy: { createdAt: "desc" } }));
    assert.equal((entry?.metadata as { rows?: number } | null)?.rows, rows);
  });
});

describe("AI insights quota", () => {
  test("requests beyond the organisation's daily limit are refused before any model call", async () => {
    const saved = process.env.AI_INSIGHTS_DAILY_LIMIT;
    try {
      process.env.AI_INSIGHTS_DAILY_LIMIT = "2";
      await runForTenant(a.organisationId, () => prisma.auditLog.createMany({ data: [1, 2].map(() => ({ organisationId: a.organisationId, action: "report.insights_requested", objectType: "Organisation" })) }));
      const refused = await call(a.cookie, "POST", org("/reports/insights"), {});
      assert.equal(refused.status, 429, refused.text);
      assert.match(refused.body.message, /today's 2 AI insight requests/);
    } finally {
      if (saved === undefined) delete process.env.AI_INSIGHTS_DAILY_LIMIT; else process.env.AI_INSIGHTS_DAILY_LIMIT = saved;
    }
  });
});

describe("report funnel", () => {
  test("the SQL funnel matches the furthest stage each lead reached", async () => {
    const stages = (await call(a.cookie, "GET", org("/stages"))).body as Array<{ id: string; name: string; outcome: string; position: number }>;
    const open = stages.filter((s) => s.outcome === "OPEN").sort((x, y) => x.position - y.position);
    const won = stages.find((s) => s.outcome === "WON")!;
    const lost = stages.find((s) => s.outcome === "LOST")!;
    // Lead paths: stay in stage 1; go to stage 2 then back to 1; reach the won stage; reach stage 2 then lose.
    const paths = [[], [open[1]!.id, open[0]!.id], [open[1]!.id, won.id], [open[1]!.id, lost.id]];
    for (const path of paths) {
      const lead = (await call(a.cookie, "POST", org("/leads/quick"), { fullName: "Funnel", phone: phone(), source: `Funnel ${runId}` })).body.lead;
      for (const stageId of path) assert.equal((await call(a.cookie, "PATCH", org(`/leads/${lead.id}`), { stageId })).status, 200);
    }
    const summary = (await call(a.cookie, "GET", org("/reports/summary"))).body;
    const reached = Object.fromEntries(summary.pipeline.funnel.map((f: { name: string; reached: number }) => [f.name, f.reached]));
    const leadsBefore = summary.totals.leads - paths.length; // quick leads from other tests sit in the first stage
    assert.equal(reached[open[0]!.name], leadsBefore + 4, "every lead reached the first stage");
    assert.equal(reached[open[1]!.name], 3, "three leads reached the second stage, even the one that moved back");
    assert.equal(reached[won.name], 1);
    assert.equal(summary.pipeline.lost, 1);
  });
});

describe("rate limits and request size", () => {
  test("every route is rate limited, including ones that had no limit before", async () => {
    const response = await call(a.cookie, "GET", org("/customers"));
    assert.equal(response.status, 200);
    assert.ok(Number(response.headers.get("x-ratelimit-limit")) > 0, "rate limit headers present");
  });

  test("a spoofed X-Forwarded-For does not escape the sign-in limit", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      statuses.push((await call(null, "POST", "/auth/login", { email: `nobody-${runId}@example.test`, password: "x" }, { "x-forwarded-for": `203.0.113.${i}` })).status);
    }
    assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
    assert.ok(statuses.slice(5).every((s) => s === 429), statuses.join(","));
  });

  test("client IP: a configured proxy header is used, with its port removed", () => {
    const saved = process.env.CLIENT_IP_HEADER;
    const request = (headers: Record<string, string>) => ({ ip: "10.0.0.5", socket: {}, get: (name: string) => headers[name.toLowerCase()] }) as never;
    try {
      delete process.env.CLIENT_IP_HEADER;
      assert.equal(clientIp(request({ "cloudfront-viewer-address": "198.51.100.7:443" })), "10.0.0.5", "ignored unless configured");
      process.env.CLIENT_IP_HEADER = "CloudFront-Viewer-Address";
      assert.equal(clientIp(request({ "cloudfront-viewer-address": "198.51.100.7:46532" })), "198.51.100.7");
      assert.equal(clientIp(request({ "cloudfront-viewer-address": "2001:db8::7:46532" })), "2001:db8::7");
      assert.equal(clientIp(request({ "cloudfront-viewer-address": "[2001:db8::7]:46532" })), "2001:db8::7");
      assert.equal(clientIp(request({})), "10.0.0.5");
    } finally {
      if (saved === undefined) delete process.env.CLIENT_IP_HEADER; else process.env.CLIENT_IP_HEADER = saved;
    }
  });

  test("the public lead form refuses bodies over 16 KB", async () => {
    const key = (await runAsSystem(() => prisma.organisation.findUniqueOrThrow({ where: { id: a.organisationId }, select: { publicLeadKey: true } }))).publicLeadKey;
    const big = await call(null, "POST", `/public/lead-capture/${key}`, { fullName: "x".repeat(17 * 1024), phone: phone() });
    assert.equal(big.status, 413);
    const fine = await call(null, "POST", `/public/lead-capture/${key}`, { fullName: "Form Visitor", phone: phone() });
    assert.equal(fine.status, 201, fine.text);
  });
});

describe("public enquiry form: notice and consent (1C)", () => {
  test("the form shows who receives the enquiry, why, and the privacy notice; the box records consent with evidence", async () => {
    const settings = await call(a.cookie, "PATCH", org("/settings"), { privacyNoticeUrl: "https://clinic.example/privacy", privacyNoticeVersion: "2026-12" });
    assert.equal(settings.status, 200, settings.text);
    assert.equal((await call(a.cookie, "PATCH", org("/settings"), { privacyNoticeUrl: "http://clinic.example/privacy" })).status, 400, "https only");

    const key = (await runAsSystem(() => prisma.organisation.findUniqueOrThrow({ where: { id: a.organisationId }, select: { publicLeadKey: true } }))).publicLeadKey;
    const info = await call(null, "GET", `/public/lead-capture/${key}`);
    assert.equal(info.status, 200, info.text);
    assert.equal(info.body.name, "Integrations Clinic (test)");
    assert.equal(info.body.privacyNoticeUrl, "https://clinic.example/privacy");
    assert.match(info.body.purpose, /reply to your enquiry/);
    assert.match(info.body.consentText, /offers and reminders/);

    const consentsOf = async (digits: string) => {
      const customer = await runForTenant(a.organisationId, () => prisma.customer.findFirstOrThrow({ where: { organisationId: a.organisationId, phoneNormalized: `91${digits}` } }));
      return runForTenant(a.organisationId, () => prisma.consentRecord.findMany({ where: { customerId: customer.id }}));
    };
    const without = phone();
    assert.equal((await call(null, "POST", `/public/lead-capture/${key}`, { fullName: "No Box", phone: without })).status, 201);
    assert.deepEqual(await consentsOf(without), [], "no consent unless the box is ticked");

    const ticked = phone();
    const email = `form-${runId}@example.test`;
    assert.equal((await call(null, "POST", `/public/lead-capture/${key}`, { fullName: "Ticked Box", phone: ticked, email, contactConsent: true })).status, 201);
    const given = await consentsOf(ticked);
    assert.deepEqual(given.map((c) => c.channel).sort(), ["EMAIL", "SMS", "WHATSAPP"]);
    assert.ok(given.every((c) => c.action === "GRANTED" && c.policyVersion === "2026-12" && c.source === "Website enquiry form"));
    assert.match(given.find((c) => c.channel === "EMAIL")!.evidenceRef ?? "", /^form=capture-consent-v1;lead=[0-9a-f-]{36};notice=https:\/\/clinic\.example\/privacy$/);
  });
});
