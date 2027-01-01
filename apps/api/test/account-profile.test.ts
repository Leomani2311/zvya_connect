// Account settings: a person changes their own name and sees every organisation they belong to,
// with their role and access in each. Only their own memberships are ever listed.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.85.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;
async function raw(cookie: string | null, method: string, path: string, body?: unknown) {
  const r = await fetch(`${baseUrl}${path}`, { method, headers: { ...(cookie ? { cookie } : {}), [IP_HEADER]: freshIp(), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined };
}

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("account profile", () => {
  test("a person changes their own name; it is validated and audited without other data", async () => {
    const a = await createTenant("Profile A");
    const r = await raw(a.cookie, "PATCH", "/auth/me", { fullName: "  Priya Raman  " });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.fullName, "Priya Raman");
    assert.equal((await raw(a.cookie, "GET", "/auth/me")).body.user.fullName, "Priya Raman", "kept after reload");
    assert.equal((await raw(a.cookie, "PATCH", "/auth/me", { fullName: "P" })).status, 400, "too short");
    assert.equal((await raw(a.cookie, "PATCH", "/auth/me", { fullName: "Priya", email: "x@example.test" })).status, 400, "email can't be changed here");
    assert.equal((await raw(null, "PATCH", "/auth/me", { fullName: "Someone" })).status, 401);
    const audit = await runForTenant(a.organisationId, () => prisma.auditLog.findMany({ where: { organisationId: a.organisationId, action: "user.profile_updated" }, select: { actorUserId: true, metadata: true } }));
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.actorUserId, a.userId);
    assert.ok(!JSON.stringify(audit).includes("Priya"), "the name itself is not in the audit log");
  });
});

describe("my organisations", () => {
  test("lists only my memberships, with role, admin access and permissions", async () => {
    const a = await createTenant("Mine A");
    const b = await createTenant("Mine B");
    const c = await createTenant("Not mine C");
    // The owner of A is also an analyst in B, and invited to C but hasn't accepted.
    await runAsSystem(async () => {
      await prisma.membership.create({ data: { organisationId: b.organisationId, userId: a.userId, role: "ANALYST", status: "ACTIVE" } });
      await prisma.membership.create({ data: { organisationId: c.organisationId, userId: a.userId, role: "SALES_MANAGER", status: "INVITED" } });
    });
    const r = await raw(a.cookie, "GET", "/auth/me/organisations");
    assert.equal(r.status, 200);
    const byOrg = new Map(r.body.organisations.map((o: { organisation: { id: string } }) => [o.organisation.id, o]));
    assert.equal(byOrg.size, 3);
    const inA: any = byOrg.get(a.organisationId), inB: any = byOrg.get(b.organisationId), inC: any = byOrg.get(c.organisationId);
    assert.equal(inA.roleName, "Owner"); assert.equal(inA.adminAccess, "full"); assert.equal(inA.status, "ACTIVE");
    assert.ok(inA.permissions.some((p: { key: string }) => p.key === "team.manage"));
    assert.equal(inB.roleName, "Analyst"); assert.equal(inB.adminAccess, "none");
    assert.deepEqual(inB.permissions.map((p: { key: string }) => p.key).sort(), ["customers.export", "reports.insights"]);
    assert.equal(inC.status, "INVITED");

    // B's owner sees only B: nothing of A's or C's.
    const other = await raw(b.cookie, "GET", "/auth/me/organisations");
    assert.deepEqual(other.body.organisations.map((o: { organisation: { id: string } }) => o.organisation.id), [b.organisationId]);
    assert.equal((await raw(null, "GET", "/auth/me/organisations")).status, 401);
  });

  test("a custom role shows its own name, and partial admin access", async () => {
    const a = await createTenant("Custom A");
    const role = await runForTenant(a.organisationId, () => prisma.role.create({ data: { organisationId: a.organisationId, name: "Front desk lead", permissions: ["records.write", "team.manage"] } }));
    const lead: Tenant = await createMember(a, "CUSTOM", role.id);
    const mine = (await raw(lead.cookie, "GET", "/auth/me/organisations")).body.organisations;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].roleName, "Front desk lead");
    assert.equal(mine[0].adminAccess, "partial");
  });
});
