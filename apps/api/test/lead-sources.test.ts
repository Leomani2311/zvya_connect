// Lead sources: opt-in counts (by name, this workspace only, deleted leads left out), and renaming a
// source carries every record that stores its name, in this workspace only, all or nothing.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.80.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;
async function raw(who: Tenant, method: string, path: string, body?: unknown) {
  const r = await fetch(`${baseUrl}/organisations/${who.organisationId}${path}`, { method, headers: { cookie: who.cookie, [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined, text };
}
async function call(who: Tenant, method: string, path: string, body?: unknown) {
  const r = await raw(who, method, path, body);
  assert.ok(r.status < 300, `${r.status} ${r.text}`);
  return r.body;
}
const lead = (t: Tenant, source: string) => call(t, "POST", "/leads/quick", { fullName: "Ravi Kumar", phone: `+91 98${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, source });

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("lead source counts", () => {
  test("opt-in counts per source, this workspace only, deleted and old leads handled", async () => {
    const a = await createTenant("Source counts A");
    const b = await createTenant("Source counts B");
    await call(a, "POST", "/lead-sources", { name: "Trade fair" });
    await call(b, "POST", "/lead-sources", { name: "Trade fair" });
    const l1 = await lead(a, "Trade fair"); await lead(a, "Trade fair"); const l3 = await lead(a, "Trade fair");
    await lead(b, "Trade fair"); // another workspace: never counted in A
    await runForTenant(a.organisationId, async () => {
      await prisma.lead.update({ where: { id: l1.id ?? l1.lead?.id }, data: { createdAt: new Date(Date.now() - 200 * 86_400_000) } });
      await prisma.lead.update({ where: { id: l3.id ?? l3.lead?.id }, data: { deletedAt: new Date() } });
    });

    const plain = await call(a, "GET", "/lead-sources");
    assert.ok(plain.every((s: any) => !("leadCount" in s)), "counts only when asked");
    const counted = await call(a, "GET", "/lead-sources?includeInactive=true&counts=true");
    const fair = counted.find((s: any) => s.name === "Trade fair");
    assert.equal(fair.leadCount, 2, "deleted lead left out");
    assert.equal(fair.recentCount, 1, "only the last 90 days");
    assert.ok(counted.filter((s: any) => s.name !== "Trade fair").every((s: any) => typeof s.leadCount === "number"));
  });

  test("renaming a source moves its leads, customers, spend, ad connections and rules; this workspace only", async () => {
    const a = await createTenant("Source rename A");
    const b = await createTenant("Source rename B");
    const src = await call(a, "POST", "/lead-sources", { name: "Expo" });
    await call(a, "POST", "/lead-sources", { name: "Radio" });
    await call(b, "POST", "/lead-sources", { name: "Expo" });
    const l1 = await lead(a, "Expo"); await lead(a, "Expo");
    await lead(b, "Expo");
    const month = new Date(Date.UTC(2026, 11, 1));
    let ruleId = "";
    await runForTenant(a.organisationId, async () => {
      await prisma.sourceSpend.create({ data: { organisationId: a.organisationId, source: "Expo", month, amountPaise: 50_000n } });
      await prisma.adLeadConnection.create({ data: { organisationId: a.organisationId, platform: "GOOGLE_ADS", keyHash: "1".repeat(64), keyHint: "1111", sourceName: "Expo" } });
      ruleId = (await prisma.automationRule.create({ data: { organisationId: a.organisationId, name: "Expo leads", trigger: "LEAD_CREATED", conditions: { sources: ["Expo", "Radio"] }, actions: [] } })).id;
      await prisma.customer.updateMany({ where: { organisationId: a.organisationId }, data: { source: "Expo" } });
    });
    await runForTenant(b.organisationId, () => prisma.sourceSpend.create({ data: { organisationId: b.organisationId, source: "Expo", month, amountPaise: 1n } }));

    // Denied: members without settings.manage.
    const analyst = await createMember(a, "ANALYST");
    assert.equal((await raw(analyst, "PATCH", `/lead-sources/${src.id}`, { name: "Trade expo" })).status, 403);
    // A name already in use is refused and nothing moves.
    const taken = await raw(a, "PATCH", `/lead-sources/${src.id}`, { name: "Radio" });
    assert.equal(taken.status, 409, taken.text);
    assert.equal(taken.body.code, "LEAD_SOURCE_NAME_TAKEN");
    assert.equal(await runForTenant(a.organisationId, () => prisma.lead.count({ where: { organisationId: a.organisationId, source: "Expo" } })), 2);

    const renamed = await call(a, "PATCH", `/lead-sources/${src.id}`, { name: "Trade expo" });
    assert.equal(renamed.name, "Trade expo");
    assert.deepEqual(renamed.renamed, { leads: 2, customers: 2, adConnections: 1, spendRows: 1, automationRules: 1 });
    await runForTenant(a.organisationId, async () => {
      const o = a.organisationId;
      assert.equal(await prisma.lead.count({ where: { organisationId: o, source: "Expo" } }), 0);
      assert.equal((await prisma.lead.findUniqueOrThrow({ where: { id: l1.id ?? l1.lead?.id } })).source, "Trade expo");
      assert.equal(await prisma.customer.count({ where: { organisationId: o, source: "Trade expo" } }), 2);
      assert.equal((await prisma.sourceSpend.findFirstOrThrow({ where: { organisationId: o } })).source, "Trade expo");
      assert.equal((await prisma.adLeadConnection.findFirstOrThrow({ where: { organisationId: o } })).sourceName, "Trade expo");
      assert.deepEqual((await prisma.automationRule.findUniqueOrThrow({ where: { id: ruleId } })).conditions, { sources: ["Trade expo", "Radio"] });
    });
    const counted = await call(a, "GET", "/lead-sources?counts=true");
    assert.equal(counted.find((s: any) => s.name === "Trade expo").leadCount, 2, "counts follow the rename");

    // The other workspace's records keep "Expo".
    await runForTenant(b.organisationId, async () => {
      assert.equal(await prisma.lead.count({ where: { organisationId: b.organisationId, source: "Expo" } }), 1);
      assert.equal((await prisma.sourceSpend.findFirstOrThrow({ where: { organisationId: b.organisationId } })).source, "Expo");
    });
    // Another workspace's source id can't be renamed.
    assert.equal((await raw(b, "PATCH", `/lead-sources/${src.id}`, { name: "Hijack" })).status, 404);
    // Switching a source off is not a rename.
    const off = await call(a, "PATCH", `/lead-sources/${src.id}`, { active: false });
    assert.equal(off.active, false); assert.equal(off.renamed, undefined);
  });
});
