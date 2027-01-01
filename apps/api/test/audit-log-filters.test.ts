// Audit log filters: an action prefix to include, one to leave out, and a person; each stays inside
// the workspace, invalid values are rejected, and the log stays readable only with audit.view.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.81.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
let app: INestApplication;
let baseUrl: string;
async function raw(who: Tenant, path: string) {
  const r = await fetch(`${baseUrl}/organisations/${who.organisationId}${path}`, { headers: { cookie: who.cookie, [IP_HEADER]: freshIp() } });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : undefined, text };
}
type Page = { data: Array<{ action: string; actor: { id: string } | null }>; nextCursor: string | null };
const actions = (p: Page) => p.data.map((e) => e.action);

before(async () => {
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});
after(async () => { await app.close(); await cleanupTenants(); });

describe("audit log filters", () => {
  test("include, exclude and person filters, inside this workspace only", async () => {
    const a = await createTenant("Audit filters A");
    const b = await createTenant("Audit filters B");
    const manager = await createMember(a, "ADMIN");
    const log = (t: Tenant, userId: string | null, action: string) => runAsSystem(() => prisma.auditLog.create({ data: { organisationId: t.organisationId, actorUserId: userId, action, objectType: "Test" } }));
    await log(a, a.userId, "auth.login");
    await log(a, a.userId, "customer.created");
    await log(a, manager.userId, "auth.login");
    await log(a, manager.userId, "lead.created");
    await log(b, b.userId, "customer.created");
    await log(b, b.userId, "lead.created");

    const all = (await raw(a, "/audit-logs?limit=100")).body as Page;
    assert.ok(actions(all).includes("auth.login"));

    const noSignIns = (await raw(a, "/audit-logs?limit=100&exclude=auth.")).body as Page;
    assert.ok(noSignIns.data.length > 0);
    assert.ok(noSignIns.data.every((e) => !e.action.startsWith("auth.")), "exclude leaves out the prefix");
    assert.ok(actions(noSignIns).includes("customer.created") && actions(noSignIns).includes("lead.created"));

    // Include and exclude together: the include wins over the rest, the exclude trims it.
    const leads = (await raw(a, "/audit-logs?limit=100&action=lead&exclude=lead.created")).body as Page;
    assert.ok(leads.data.every((e) => e.action.startsWith("lead") && e.action !== "lead.created"));

    const byManager = (await raw(a, `/audit-logs?limit=100&actorUserId=${manager.userId}&exclude=auth.`)).body as Page;
    assert.deepEqual(actions(byManager).filter((x) => x === "lead.created"), ["lead.created"]);
    assert.ok(byManager.data.every((e) => e.actor?.id === manager.userId && !e.action.startsWith("auth.")));

    // Another workspace's person gives nothing here, and B's entries never show in A.
    const other = (await raw(a, `/audit-logs?limit=100&actorUserId=${b.userId}`)).body as Page;
    assert.equal(other.data.length, 0);
    assert.ok(!all.data.some((e) => e.actor?.id === b.userId));
  });

  test("invalid filters are rejected and the log needs audit.view", async () => {
    const a = await createTenant("Audit filters C");
    assert.equal((await raw(a, `/audit-logs?exclude=${"x".repeat(101)}`)).status, 400);
    assert.equal((await raw(a, "/audit-logs?exclude=")).status, 400);
    assert.equal((await raw(a, "/audit-logs?actorUserId=not-a-uuid")).status, 400);
    const support = await createMember(a, "SUPPORT_EXECUTIVE");
    assert.equal((await raw(support, "/audit-logs?exclude=auth.")).status, 403);
  });
});
