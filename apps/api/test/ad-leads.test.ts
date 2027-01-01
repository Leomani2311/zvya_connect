// Leads from ad platforms: the Google Ads lead-form webhook (key, tests, duplicates, pausing,
// permissions, isolation) and tracked enquiry-form links for ChatGPT ads and Google Business Profile.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { googleLeadFields } from "../src/modules/crm/ad-leads.controller.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.76.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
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

const ads = (t: Tenant, rest = "") => `/organisations/${t.organisationId}/ad-leads${rest}`;
const googleLead = (key: string, over: Record<string, unknown> = {}) => ({
  lead_id: `lead-${randomUUID()}`, api_version: "1.0", form_id: 4001, campaign_id: 9001, google_key: key, is_test: false,
  user_column_data: [
    { column_name: "First Name", string_value: "Meera", column_id: "FIRST_NAME" },
    { column_name: "Last Name", string_value: "Iyer", column_id: "LAST_NAME" },
    { column_name: "User Phone", string_value: `+91 98${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, column_id: "PHONE_NUMBER" },
    { column_name: "City", string_value: "Chennai", column_id: "CITY" },
  ],
  some_future_field: { ignored: true }, ...over,
});
async function leadsFrom(t: Tenant, source: string) {
  return runAsSystem(() => prisma.lead.count({ where: { organisationId: t.organisationId, source } }));
}

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("Google Ads columns", () => {
  test("full name, or first and last; work email and phone; bad email dropped", () => {
    assert.deepEqual(googleLeadFields([{ column_id: "FULL_NAME", string_value: " Ravi Kumar " }, { column_id: "WORK_EMAIL", string_value: "ravi@example.com" }]),
      { fullName: "Ravi Kumar", phone: undefined, email: "ravi@example.com", city: undefined });
    assert.equal(googleLeadFields([{ column_id: "FIRST_NAME", string_value: "Asha" }]).fullName, "Asha");
    assert.equal(googleLeadFields([{ column_id: "EMAIL", string_value: "not-an-email" }]).email, undefined);
    assert.equal(googleLeadFields([]).fullName, "Google Ads enquiry");
  });
});

describe("Google Ads lead-form webhook", () => {
  test("connect, test data, a real lead once, duplicates, rotation and disconnect", async () => {
    const t = await createTenant("ads-google");
    assert.deepEqual(ok(await call(t, "GET", ads(t))), []);
    const made = ok(await call(t, "POST", ads(t, "/google-ads/key")));
    assert.match(made.key, /^zg_/);
    assert.equal(made.keyHint, made.key.slice(-4));
    const listed = ok(await call(t, "GET", ads(t)));
    assert.equal(listed.length, 1);
    assert.ok(!JSON.stringify(listed).includes(made.key), "the key is shown once only");
    const hook = made.webhookPath as string;

    const testLead = await call(null, "POST", hook, googleLead(made.key, { is_test: true }));
    assert.equal(testLead.status, 200, testLead.text);
    assert.equal(testLead.body.test, true);
    assert.equal(await leadsFrom(t, "Google Ads"), 0, "test data creates nothing");
    assert.ok(ok(await call(t, "GET", ads(t)))[0].lastTestAt);

    const lead = googleLead(made.key);
    assert.equal((await call(null, "POST", hook, lead)).status, 200);
    assert.equal(await leadsFrom(t, "Google Ads"), 1);
    const customer = await runAsSystem(() => prisma.customer.findFirst({ where: { organisationId: t.organisationId, source: "Google Ads" } }));
    assert.equal(customer?.fullName, "Meera Iyer");
    assert.equal(customer?.city, "Chennai");
    const received = await runAsSystem(() => prisma.lead.findFirst({ where: { organisationId: t.organisationId, source: "Google Ads" } }));
    assert.deepEqual(received?.sourceDetail, { platform: "google_ads", campaignId: "9001", formId: "4001" }, "ad attribution kept on the lead");
    const again = await call(null, "POST", hook, lead);
    assert.equal(again.body.duplicate, true);
    assert.equal(await leadsFrom(t, "Google Ads"), 1, "a retried delivery makes no second lead");
    const state = ok(await call(t, "GET", ads(t)))[0];
    assert.equal(state.leadCount, 1);
    assert.ok(state.lastLeadAt);
    const sources = await runAsSystem(() => prisma.leadSource.findMany({ where: { organisationId: t.organisationId, name: "Google Ads" } }));
    assert.equal(sources.length, 1, "Google Ads is a lead source for spend reports");

    const rotated = ok(await call(t, "POST", ads(t, "/google-ads/key")));
    assert.equal(rotated.webhookPath, hook, "rotating keeps the URL");
    assert.equal((await call(null, "POST", hook, googleLead(made.key))).body.code, "AD_LEAD_KEY_INVALID");
    assert.equal((await call(null, "POST", hook, googleLead(rotated.key))).status, 200);

    assert.equal((await call(t, "DELETE", ads(t, "/google-ads"))).status, 204);
    assert.equal((await call(null, "POST", hook, googleLead(rotated.key))).status, 404);
    const audit = await runAsSystem(() => prisma.auditLog.findMany({ where: { organisationId: t.organisationId, action: { startsWith: "ad_connection" } }, orderBy: { createdAt: "asc" } }));
    assert.deepEqual(audit.map((a) => a.action), ["ad_connection.created", "ad_connection.key_rotated", "ad_connection.removed"]);
  });

  test("refusals: wrong or missing key, no contact, paused, lead intake off, unknown connection", async () => {
    const t = await createTenant("ads-refuse");
    const { key, webhookPath: hook } = ok(await call(t, "POST", ads(t, "/google-ads/key")));
    const wrong = await call(null, "POST", hook, googleLead("zg_wrong"));
    assert.equal(wrong.status, 403); assert.equal(wrong.body.code, "AD_LEAD_KEY_INVALID");
    const { google_key: _k, ...keyless } = googleLead(key);
    assert.equal((await call(null, "POST", hook, keyless)).body.code, "AD_LEAD_KEY_INVALID");
    const noContact = await call(null, "POST", hook, googleLead(key, { user_column_data: [{ column_id: "FULL_NAME", string_value: "No Contact" }] }));
    assert.equal(noContact.status, 400); assert.equal(noContact.body.code, "AD_LEAD_NO_CONTACT");
    ok(await call(t, "PATCH", ads(t, "/google-ads"), { active: false }));
    assert.equal((await call(null, "POST", hook, googleLead(key))).body.code, "AD_LEADS_OFF");
    ok(await call(t, "PATCH", ads(t, "/google-ads"), { active: true }));
    await runAsSystem(() => prisma.organisation.update({ where: { id: t.organisationId }, data: { featureOverrides: { leadCapture: false } } }));
    assert.equal((await call(null, "POST", hook, googleLead(key))).body.code, "AD_LEADS_OFF");
    assert.equal((await call(null, "POST", `/public/ad-leads/google-ads/${randomUUID()}`, googleLead(key))).status, 404);
    assert.equal((await call(null, "POST", "/public/ad-leads/google-ads/not-a-uuid", googleLead(key))).status, 404);
    assert.equal(await leadsFrom(t, "Google Ads"), 0);
  });

  test("only integration managers connect; other organisations can't see or use the connection", async () => {
    const t = await createTenant("ads-perm");
    const other = await createTenant("ads-other");
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "GET", ads(t))).status, 403);
    assert.equal((await call(agent, "POST", ads(t, "/google-ads/key"))).status, 403);
    const { key, webhookPath } = ok(await call(t, "POST", ads(t, "/google-ads/key")));
    assert.equal((await call(other, "GET", ads(t))).status, 403);
    assert.equal((await call(other, "DELETE", ads(t, "/google-ads"))).status, 403);
    assert.deepEqual(ok(await call(other, "GET", ads(other))), []);
    assert.equal((await call(other, "PATCH", ads(other, "/google-ads"), { active: false })).body.code, "AD_CONNECTION_NOT_FOUND");
    assert.equal((await call(null, "POST", webhookPath, googleLead(key))).status, 200);
    assert.equal(await leadsFrom(other, "Google Ads"), 0, "the lead went to its own organisation only");
    assert.equal(await leadsFrom(t, "Google Ads"), 1);
  });
});

describe("tracked enquiry-form links", () => {
  test("?source= records ChatGPT ads and Google Business Profile; unknown sources stay Website", async () => {
    const t = await createTenant("ads-tracked");
    const { publicLeadKey } = await runAsSystem(() => prisma.organisation.findUniqueOrThrow({ where: { id: t.organisationId }, select: { publicLeadKey: true } }));
    const form = (source: string, n: number) => call(null, "POST", `/public/lead-capture/${publicLeadKey}`, { fullName: `Visitor ${n}`, phone: `+91 97${String(10_000_000 + n)}`, source });
    assert.equal((await form("chatgpt-ads", 1)).status, 201);
    assert.equal((await form("google-business-profile", 2)).status, 201);
    assert.equal((await form("something-else", 3)).status, 201);
    assert.equal(await leadsFrom(t, "ChatGPT Ads"), 1);
    assert.equal(await leadsFrom(t, "Google Business Profile"), 1);
    assert.equal(await leadsFrom(t, "Website"), 1);
    assert.equal(await leadsFrom(t, "something-else"), 0, "free text from the public is never stored as a source");
  });
});
