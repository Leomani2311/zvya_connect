// Branches: the managers' overview with counts, editing, deactivating, and refusals.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.77.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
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

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("branches", () => {
  test("overview counts, edit, deactivate and reactivate, audited", async () => {
    const t = await createTenant("br-main");
    const north = ok(await call(t, "POST", org(t, "/branches"), { name: "North", city: "Pune", timezone: "Asia/Kolkata" }));
    const south = ok(await call(t, "POST", org(t, "/branches"), { name: "South" }));
    const customer = ok(await call(t, "POST", org(t, "/customers"), { fullName: "Lakshmi Rao", phone: "+91 9811112222", branchId: north.id }));
    await runAsSystem(() => prisma.lead.updateMany({ where: { organisationId: t.organisationId, customerId: customer.id }, data: { branchId: north.id } }));
    let overview = ok(await call(t, "GET", org(t, "/branches/overview")));
    const n = overview.find((b: any) => b.id === north.id);
    assert.equal(n.counts.customers, 1);
    assert.equal(overview.find((b: any) => b.id === south.id).counts.customers, 0);

    const renamed = ok(await call(t, "PATCH", org(t, `/branches/${south.id}`), { name: "South Bay", city: "Chennai", timezone: "Asia/Dubai" }));
    assert.equal(renamed.name, "South Bay"); assert.equal(renamed.timezone, "Asia/Dubai");
    ok(await call(t, "PATCH", org(t, `/branches/${south.id}`), { active: false }));
    assert.ok(!ok(await call(t, "GET", org(t, "/branches"))).some((b: any) => b.id === south.id), "inactive branches leave pickers");
    overview = ok(await call(t, "GET", org(t, "/branches/overview")));
    assert.equal(overview.find((b: any) => b.id === south.id).active, false, "managers still see them");
    ok(await call(t, "PATCH", org(t, `/branches/${south.id}`), { active: true }));
    ok(await call(t, "PATCH", org(t, `/branches/${south.id}`), { active: true }));
    const audit = await runAsSystem(() => prisma.auditLog.findMany({ where: { organisationId: t.organisationId, objectId: south.id }, orderBy: { createdAt: "asc" } }));
    assert.deepEqual(audit.map((a) => a.action), ["branch.created", "branch.updated", "branch.deactivated", "branch.reactivated"], "no entry when nothing changed");
  });

  test("refusals: bad time zone, taken name, unknown fields, unknown or foreign branch", async () => {
    const t = await createTenant("br-refuse");
    const other = await createTenant("br-other");
    const a = ok(await call(t, "POST", org(t, "/branches"), { name: "Alpha" }));
    ok(await call(t, "POST", org(t, "/branches"), { name: "Beta" }));
    assert.equal((await call(t, "PATCH", org(t, `/branches/${a.id}`), { timezone: "Mars/Olympus" })).body.code, "VALIDATION_ERROR");
    const taken = await call(t, "PATCH", org(t, `/branches/${a.id}`), { name: "Beta" });
    assert.equal(taken.status, 409); assert.equal(taken.body.code, "BRANCH_NAME_TAKEN");
    assert.equal((await call(t, "POST", org(t, "/branches"), { name: "Beta" })).body.code, "BRANCH_NAME_TAKEN");
    assert.equal((await call(t, "PATCH", org(t, `/branches/${a.id}`), { organisationId: other.organisationId })).body.code, "VALIDATION_ERROR");
    assert.equal((await call(t, "PATCH", org(t, `/branches/${randomUUID()}`), { name: "X" })).body.code, "BRANCH_NOT_FOUND");
    assert.equal((await call(other, "PATCH", org(other, `/branches/${a.id}`), { name: "Stolen" })).body.code, "BRANCH_NOT_FOUND");
    assert.equal((await call(other, "PATCH", org(t, `/branches/${a.id}`), { name: "Stolen" })).status, 403);
    assert.equal((await call(other, "GET", org(t, "/branches/overview"))).status, 403);
    assert.ok(!ok(await call(other, "GET", org(other, "/branches/overview"))).some((b: any) => b.id === a.id));
    const still = await runAsSystem(() => prisma.branch.findUniqueOrThrow({ where: { id: a.id } }));
    assert.equal(still.name, "Alpha");
  });

  test("only managers see the overview or edit branches", async () => {
    const t = await createTenant("br-perm");
    const a = ok(await call(t, "POST", org(t, "/branches"), { name: "Only" }));
    const agent = await createMember(t, "SUPPORT_EXECUTIVE");
    assert.equal((await call(agent, "GET", org(t, "/branches/overview"))).status, 403);
    assert.equal((await call(agent, "PATCH", org(t, `/branches/${a.id}`), { active: false })).status, 403);
    assert.ok(ok(await call(agent, "GET", org(t, "/branches"))).some((b: any) => b.id === a.id), "everyone can still pick a branch");
  });
});
