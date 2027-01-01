// Lead data for scoring: enquiry message, product of interest, lost reasons, first contact, campaign tags.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { googleLeadAnswers } from "../src/modules/crm/ad-leads.controller.js";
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

const org = (t: Tenant, rest = "") => `/organisations/${t.organisationId}${rest}`;
let n = 0;
const phone = () => `+91 96${String(10_000_000 + (++n) * 7919 + Math.floor(Math.random() * 1000))}`;
const product = (t: Tenant, name: string) => runAsSystem(() => prisma.knowledgeProduct.create({ data: { organisationId: t.organisationId, name, position: 0 } }));
const stored = (id: string) => runAsSystem(() => prisma.lead.findUniqueOrThrow({ where: { id } }));
async function stages(t: Tenant) { return ok(await call(t, "GET", org(t, "/stages"))) as Array<{ id: string; outcome: string; position: number }>; }

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("lead data for scoring", () => {
  test("enquiry message and product of interest: saved, listed, edited, cleared; other organisations' products refused", async () => {
    const t = await createTenant("ld-main");
    const other = await createTenant("ld-other");
    const mine = await product(t, "Annual plan");
    const theirs = await product(other, "Their plan");
    const made = ok(await call(t, "POST", org(t, "/leads/quick"), { fullName: "Kavya Menon", phone: phone(), source: "Walk-in", enquiryMessage: "  Wants the annual plan for 3 people  ", productId: mine.id }));
    const lead = await stored(made.lead.id);
    assert.equal(lead.enquiryMessage, "Wants the annual plan for 3 people");
    assert.equal(lead.productId, mine.id);
    const listed = ok(await call(t, "GET", org(t, "/leads?limit=50"))).data.find((l: any) => l.id === made.lead.id);
    assert.deepEqual(listed.product, { id: mine.id, name: "Annual plan" });

    const refused = await call(t, "POST", org(t, "/leads/quick"), { fullName: "X", phone: phone(), source: "Walk-in", productId: theirs.id });
    assert.equal(refused.status, 400); assert.equal(refused.body.code, "PRODUCT_NOT_FOUND");
    assert.equal((await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { productId: theirs.id })).body.code, "PRODUCT_NOT_FOUND");
    assert.equal((await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { enquiryMessage: "x".repeat(2001) })).body.code, "VALIDATION_ERROR");

    ok(await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { enquiryMessage: "", productId: null }));
    const cleared = await stored(made.lead.id);
    assert.equal(cleared.enquiryMessage, null); assert.equal(cleared.productId, null);

    ok(await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { productId: mine.id }));
    ok(await call(t, "DELETE", org(t, `/knowledge/products/${mine.id}`)));
    assert.equal((await stored(made.lead.id)).productId, null, "deleting a product unlinks its leads, nothing else");
  });

  test("lost reasons: a code only on a lost lead, cleared when reopened", async () => {
    const t = await createTenant("ld-lost");
    const s = await stages(t);
    const open = s.find((x) => x.outcome === "OPEN")!, lost = s.find((x) => x.outcome === "LOST")!;
    const made = ok(await call(t, "POST", org(t, "/leads/quick"), { fullName: "Arjun Pillai", phone: phone(), source: "Walk-in" }));
    const early = await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { lostReasonCode: "PRICE" });
    assert.equal(early.status, 400); assert.equal(early.body.code, "LOST_REASON_NOT_LOST");
    assert.equal((await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { stageId: lost.id, lostReasonCode: "CHEAPER" })).body.code, "VALIDATION_ERROR");
    ok(await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { stageId: lost.id, lostReasonCode: "COMPETITOR", lostReason: "Went with a cheaper local option" }));
    let lead = await stored(made.lead.id);
    assert.equal(lead.lostReasonCode, "COMPETITOR"); assert.equal(lead.lostReason, "Went with a cheaper local option");
    ok(await call(t, "PATCH", org(t, `/leads/${made.lead.id}`), { stageId: open.id }));
    lead = await stored(made.lead.id);
    assert.equal(lead.lostReasonCode, null); assert.equal(lead.lostReason, null);
  });

  test("first contact: set by the first stage move, appointment or personal message, and never moved", async () => {
    const t = await createTenant("ld-first");
    const s = (await stages(t)).filter((x) => x.outcome === "OPEN").sort((a, b) => a.position - b.position);
    const a = ok(await call(t, "POST", org(t, "/leads/quick"), { fullName: "Priya Nair", phone: phone(), source: "Walk-in" }));
    assert.equal((await stored(a.lead.id)).firstContactAt, null);
    ok(await call(t, "PATCH", org(t, `/leads/${a.lead.id}`), { priority: "HIGH" }));
    assert.equal((await stored(a.lead.id)).firstContactAt, null, "editing isn't contact");
    ok(await call(t, "PATCH", org(t, `/leads/${a.lead.id}`), { stageId: s[1]!.id }));
    const first = (await stored(a.lead.id)).firstContactAt;
    assert.ok(first);
    ok(await call(t, "PATCH", org(t, `/leads/${a.lead.id}`), { stageId: s[0]!.id }));
    assert.equal((await stored(a.lead.id)).firstContactAt?.getTime(), first!.getTime(), "set once");

    const b = ok(await call(t, "POST", org(t, "/leads/quick"), { fullName: "Rahul Iyer", phone: phone(), source: "Walk-in" }));
    ok(await call(t, "POST", org(t, "/appointments"), { customerId: b.customer.id, leadId: b.lead.id, title: "Intro call", startsAt: new Date(Date.now() + 86_400_000).toISOString(), allowOffShift: true }));
    assert.ok((await stored(b.lead.id)).firstContactAt, "booking an appointment is contact");
  });

  test("overview lists leads waiting for first contact; reports count lost reasons", async () => {
    const t = await createTenant("ld-dash");
    const s = await stages(t);
    const lost = s.find((x) => x.outcome === "LOST")!, next = s.filter((x) => x.outcome === "OPEN").sort((a, b) => a.position - b.position)[1]!;
    const a = ok(await call(t, "POST", org(t, "/leads/quick"), { fullName: "Waiting One", phone: phone(), source: "Walk-in" }));
    const b = ok(await call(t, "POST", org(t, "/leads/quick"), { fullName: "Contacted Two", phone: phone(), source: "Walk-in" }));
    const c = ok(await call(t, "POST", org(t, "/leads/quick"), { fullName: "Lost Three", phone: phone(), source: "Walk-in" }));
    ok(await call(t, "PATCH", org(t, `/leads/${b.lead.id}`), { stageId: next.id }));
    ok(await call(t, "PATCH", org(t, `/leads/${c.lead.id}`), { stageId: lost.id, lostReasonCode: "PRICE" }));
    const dash = ok(await call(t, "GET", org(t, "/analytics/dashboard")));
    assert.equal(dash.waitingFirstContact, 1);
    assert.deepEqual(dash.waiting.map((w: any) => w.customer.fullName), ["Waiting One"]);
    assert.equal(dash.waiting[0].id, a.lead.id);
    const from = new Date(Date.now() - 86_400_000).toISOString(), to = new Date(Date.now() + 60_000).toISOString();
    const summary = ok(await call(t, "GET", org(t, `/reports/summary?from=${from}&to=${to}`)));
    assert.deepEqual(summary.lostReasons, [{ reason: "PRICE", leads: 1 }]);
    const other = await createTenant("ld-dash-other");
    assert.equal(ok(await call(other, "GET", org(other, "/analytics/dashboard"))).waitingFirstContact, 0, "counts are per organisation");
  });

  test("public form: message and campaign tags kept; unknown tags dropped", async () => {
    const t = await createTenant("ld-form");
    const { publicLeadKey } = await runAsSystem(() => prisma.organisation.findUniqueOrThrow({ where: { id: t.organisationId }, select: { publicLeadKey: true } }));
    const sent = await call(null, "POST", `/public/lead-capture/${publicLeadKey}`, { fullName: "Form Visitor", phone: phone(), source: "chatgpt-ads", message: " Do you deliver on Sundays? ",
      utm: { utm_campaign: "diwali-offer", utm_medium: "cpc", utm_source: "chatgpt", evil: "<script>", utm_term: "  " } });
    assert.equal(sent.status, 201, sent.text);
    const lead = await runAsSystem(() => prisma.lead.findFirstOrThrow({ where: { organisationId: t.organisationId, source: "ChatGPT Ads" } }));
    assert.equal(lead.enquiryMessage, "Do you deliver on Sundays?");
    assert.deepEqual(lead.sourceDetail, { platform: "form", utm: { campaign: "diwali-offer", medium: "cpc", source: "chatgpt" } });
    assert.equal((await call(null, "POST", `/public/lead-capture/${publicLeadKey}`, { fullName: "Long", phone: phone(), message: "x".repeat(2001) })).status, 400);
  });

  test("Google Ads: the form's own questions become the enquiry message; contact columns don't", () => {
    assert.equal(googleLeadAnswers([
      { column_id: "FULL_NAME", string_value: "Meera" }, { column_id: "PHONE_NUMBER", string_value: "+91 99" },
      { column_name: "Which service?", string_value: "Home visit" }, { column_id: "custom_2", column_name: "When?", string_value: " This week " }, { column_name: "Empty", string_value: " " },
    ]), "Which service?: Home visit\nWhen?: This week");
    assert.equal(googleLeadAnswers([{ column_id: "EMAIL", string_value: "a@b.co" }]), undefined);
  });
});
