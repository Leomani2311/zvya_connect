// Pipeline templates by industry: every template is a valid pipeline and points at real catalogue
// categories; a workspace sees the ones for its own business first; reading is open to members, creating
// from one still needs settings.manage; one workspace's profile never changes another's suggestions.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { INDUSTRY_LABELS, PIPELINE_TEMPLATES } from "../src/modules/setup/pipeline-templates.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.79.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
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
const o = (t: Tenant, rest: string) => `/organisations/${t.organisationId}${rest}`;

async function setProfile(t: Tenant, industryKey: string, categoryKey: string) {
  await runAsSystem(async () => {
    const version = await prisma.businessTemplateVersion.findFirstOrThrow({ where: { status: "PUBLISHED", template: { isDefault: true } }, select: { id: true, templateId: true } });
    await prisma.organisationProfile.create({ data: { organisationId: t.organisationId, templateId: version.templateId, templateVersionId: version.id, industryKey, categoryKey, businessSize: "MICRO", employeeCount: 3, locationCount: 1, country: "IN", currency: "INR", configuration: {} } });
  });
}

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("pipeline templates", () => {
  test("every template is a valid pipeline and names real industries and categories", async () => {
    const keys = new Set<string>();
    for (const t of PIPELINE_TEMPLATES) {
      assert.ok(!keys.has(t.key), `duplicate key ${t.key}`); keys.add(t.key);
      assert.ok(t.stages.length >= 2 && t.stages.length <= 20, t.key);
      assert.ok(t.stages.some((s) => s.outcome === "OPEN"), `${t.key} has no open stage`);
      assert.equal(t.stages.filter((s) => s.outcome === "WON").length, 1, `${t.key} won stages`);
      assert.equal(t.stages.filter((s) => s.outcome === "LOST").length, 1, `${t.key} lost stages`);
      assert.equal(new Set(t.stages.map((s) => s.name.toLowerCase())).size, t.stages.length, `${t.key} repeats a stage`);
      assert.ok(t.stages.every((s) => s.name.length >= 1 && s.name.length <= 80), t.key);
      assert.ok(INDUSTRY_LABELS[t.industry], `${t.key}: unknown industry ${t.industry}`);
    }
    const catalogue = await runAsSystem(() => prisma.businessCategory.findMany({ select: { key: true, industry: { select: { key: true } } } }));
    const industryOf = new Map(catalogue.map((c) => [c.key, c.industry.key]));
    for (const t of PIPELINE_TEMPLATES) for (const c of t.categories) assert.equal(industryOf.get(c), t.industry, `${t.key}: category ${c} is not in ${t.industry}`);
    // Each catalogue industry has templates of its own.
    const industries = await runAsSystem(() => prisma.industry.findMany({ where: { active: true }, select: { key: true } }));
    for (const i of industries) assert.ok(PIPELINE_TEMPLATES.some((t) => t.industry === i.key), `no templates for ${i.key}`);
  });

  test("suggestions follow the workspace's business; other workspaces are unaffected", async () => {
    const dental = await createTenant("Pipeline templates dental");
    const plain = await createTenant("Pipeline templates plain");
    await setProfile(dental, "healthcare", "healthcare_dental_clinic");

    const a = await call(dental, "GET", o(dental, "/pipeline-templates"));
    assert.equal(a.status, 200, a.text);
    assert.deepEqual(a.body.business, { industry: "healthcare", industryName: "Healthcare", category: "healthcare_dental_clinic", categoryName: "Dental Clinic" });
    assert.equal(a.body.data[0].key, "patient_enquiries");
    assert.ok(a.body.data[0].suggested);
    const suggested = a.body.data.filter((t: any) => t.suggested);
    assert.ok(suggested.every((t: any) => t.industry === "healthcare"));
    assert.equal(a.body.data.length, PIPELINE_TEMPLATES.length, "the whole library is offered");
    assert.ok(a.body.industries.some((i: any) => i.key === "general"));

    const b = await call(plain, "GET", o(plain, "/pipeline-templates"));
    assert.equal(b.status, 200, b.text);
    assert.equal(b.body.business, null);
    assert.ok(b.body.data.every((t: any) => !t.suggested));
    assert.equal(b.body.data[0].key, "simple", "without a profile the general templates lead");

    // A workspace can't read another's templates (its profile) through its own session.
    assert.equal((await call(plain, "GET", o(dental, "/pipeline-templates"))).status, 403);
  });

  test("members can browse templates; only settings managers create from one", async () => {
    const t = await createTenant("Pipeline templates roles");
    const analyst = await createMember(t, "ANALYST");
    const list = await call(analyst, "GET", o(t, "/pipeline-templates"));
    assert.equal(list.status, 200, list.text);
    const admissions = list.body.data.find((x: any) => x.key === "admissions");
    const body = { name: "Admissions 2027", stages: admissions.stages };
    assert.equal((await call(analyst, "POST", o(t, "/pipelines"), body)).status, 403);
    const created = await call(t, "POST", o(t, "/pipelines"), body);
    assert.equal(created.status, 201, created.text);
    assert.deepEqual(created.body.stages.map((s: any) => [s.name, s.outcome]), admissions.stages.map((s: any) => [s.name, s.outcome]));
  });
});
