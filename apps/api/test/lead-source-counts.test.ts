// Lead source counts: opt-in, counted by source name within the workspace only, deleted leads left out.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.80.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;
async function call(who: Tenant, method: string, path: string, body?: unknown) {
  const r = await fetch(`${baseUrl}/organisations/${who.organisationId}${path}`, { method, headers: { cookie: who.cookie, [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  assert.ok(r.status < 300, `${r.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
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
});
