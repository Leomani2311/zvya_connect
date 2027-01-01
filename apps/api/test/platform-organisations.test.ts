// Organisation management in the admin console: status history with reasons, internal notes, the
// support timeline, support owners, list filters, CSV export and bulk actions, and their limits
// for admins scoped to some organisations.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { hashPassword } from "../src/modules/core/password.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { cleanupTenants, createTenant, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
const IP_HEADER = "x-test-client-ip";

let app: INestApplication;
let baseUrl: string;
let lastOctet = 0;
const freshIp = () => `10.68.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;

type Who = { cookie: string; ip?: string } | null;
type Result = { status: number; body: any; text: string; headers: Headers };
async function call(who: Who, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), [IP_HEADER]: who?.ip ?? freshIp() },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
function ok(result: Result, what: string) {
  assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
  return result.body;
}
const status = async (promise: Promise<Result>) => (await promise).status;

async function adminWith(options: { superAdmin?: boolean; permissions?: string[]; organisationIds?: string[]; name?: string }) {
  const address = `rls-test+${randomUUID()}@${DOMAIN}`;
  const secret = newTotpSecret();
  const user = await runAsSystem(async () => prisma.user.create({ data: {
    email: address, emailNormalized: address, fullName: options.name ?? "Org Admin", passwordHash: await hashPassword(PASSWORD), emailVerifiedAt: new Date(),
    mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaEnabledAt: new Date(),
  } }));
  trackUser(user.id);
  let roleId: string | null = null;
  if (options.permissions) {
    const role = await runAsSystem(() => prisma.platformRole.create({ data: { name: `Org test ${randomUUID().slice(0, 8)}`, permissions: options.permissions! } }));
    trackPlatformRole(role.id);
    roleId = role.id;
  }
  await runAsSystem(() => prisma.platformAdmin.create({ data: {
    userId: user.id, superAdmin: options.superAdmin ?? false, roleId,
    ...(options.organisationIds ? { scopes: { create: options.organisationIds.map((organisationId) => ({ organisationId })) } } : {}),
  } }));
  const ip = freshIp();
  const first = ok(await call({ cookie: "", ip }, "POST", "/platform/auth/login", { email: address, password: PASSWORD }), "admin login");
  const second = await fetch(`${baseUrl}/platform/auth/mfa/verify`, {
    method: "POST", headers: { "content-type": "application/json", [IP_HEADER]: ip },
    body: JSON.stringify({ mfaToken: first.mfaToken, code: hotp(base32Decode(secret), currentStep()) }),
  });
  assert.equal(second.status, 200, "admin mfa");
  const cookie = second.headers.getSetCookie().find((c) => c.startsWith("zyva_admin_session="))!.split(";")[0]!;
  return { cookie, ip, userId: user.id };
}

let superAdmin: Awaited<ReturnType<typeof adminWith>>;
let clinicA: Tenant;
let clinicB: Tenant;
let clinicC: Tenant;

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  superAdmin = await adminWith({ superAdmin: true, name: "Super Org Admin" });
  [clinicA, clinicB, clinicC] = await Promise.all([createTenant("OrgMgmtA"), createTenant("OrgMgmtB"), createTenant("OrgMgmtC")]);
});

after(async () => {
  await app?.close();
  await cleanupTenants();
  delete process.env.CLIENT_IP_HEADER;
  await prisma.$disconnect();
});

describe("status changes", () => {
  test("need a reason, and land in an append-only status history", async () => {
    const id = clinicA.organisationId;
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/tenants/${id}`, { status: "SUSPENDED" })), 400, "no reason");
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/tenants/${id}`, { status: "SUSPENDED", reason: "no" })), 400, "too short");
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${id}`, { status: "SUSPENDED", reason: "Unpaid invoice, ticket 42" }), "suspend");
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${id}`, { status: "ACTIVE", reason: "Paid in full" }), "reactivate");

    const detail = ok(await call(superAdmin, "GET", `/platform/tenants/${id}`), "detail");
    assert.deepEqual(detail.statusHistory.map((c: any) => [c.from, c.to, c.reason]), [["SUSPENDED", "ACTIVE", "Paid in full"], ["ACTIVE", "SUSPENDED", "Unpaid invoice, ticket 42"]]);
    assert.equal(detail.statusHistory[0].actor.fullName, "Super Org Admin");
    assert.equal(detail.subscription.billing, "not_set_up");
    assert.ok(Array.isArray(detail.modules));

    // Evidence: rows cannot be changed or removed, even by the system role.
    const row = await runAsSystem(() => prisma.organisationStatusChange.findFirstOrThrow({ where: { organisationId: id } }));
    await assert.rejects(runAsSystem(() => prisma.organisationStatusChange.update({ where: { id: row.id }, data: { reason: "rewritten" } })));
    await assert.rejects(runAsSystem(() => prisma.organisationStatusChange.delete({ where: { id: row.id } })));
  });

  test("changes that leave the status alone need no reason", async () => {
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${clinicB.organisationId}`, { status: "ACTIVE" }), "same status");
    const history = await runAsSystem(() => prisma.organisationStatusChange.count({ where: { organisationId: clinicB.organisationId } }));
    assert.equal(history, 0);
  });
});

describe("internal notes and the support timeline", () => {
  test("notes appear in the timeline with admin actions; their text stays out of the audit log", async () => {
    const id = clinicB.organisationId;
    const note = ok(await call(superAdmin, "POST", `/platform/tenants/${id}/notes`, { body: "Owner prefers calls after 4pm" }), "add note");
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${id}`, { status: "SUSPENDED", reason: "Requested by the owner" }), "suspend");

    const timeline = ok(await call(superAdmin, "GET", `/platform/tenants/${id}/timeline`), "timeline").data;
    assert.equal(timeline[0].action, "platform.organisation_suspended");
    assert.ok(timeline.some((i: any) => i.kind === "note" && i.id === note.id && i.body === "Owner prefers calls after 4pm"));
    assert.ok(!timeline.some((i: any) => i.action?.startsWith("platform.organisation_note_")), "note bookkeeping is not repeated");

    const audit = await runAsSystem(() => prisma.platformAuditLog.findFirstOrThrow({ where: { action: "platform.organisation_note_added", targetId: note.id } }));
    assert.ok(!JSON.stringify(audit.metadata).includes("4pm"), "the note's text is not in the audit log");
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${id}`, { status: "ACTIVE", reason: "Back on" }), "reactivate");
  });

  test("only the author (or a manager) pins, and only the author (or a super admin) deletes", async () => {
    const id = clinicB.organisationId;
    const viewer = await adminWith({ permissions: ["tenants.view"] });
    const manager = await adminWith({ permissions: ["tenants.view", "tenants.manage"] });
    const note = ok(await call(viewer, "POST", `/platform/tenants/${id}/notes`, { body: "Viewer's note" }), "viewer adds a note");
    const other = ok(await call(superAdmin, "POST", `/platform/tenants/${id}/notes`, { body: "Super admin's note" }), "another note");

    assert.equal(await status(call(viewer, "PATCH", `/platform/tenants/${id}/notes/${other.id}`, { pinned: true })), 403);
    ok(await call(manager, "PATCH", `/platform/tenants/${id}/notes/${note.id}`, { pinned: true }), "a manager pins");
    assert.equal(await status(call(manager, "DELETE", `/platform/tenants/${id}/notes/${note.id}`)), 403, "a manager cannot delete someone else's note");
    assert.equal(await status(call(viewer, "DELETE", `/platform/tenants/${id}/notes/${note.id}`)), 204, "the author can");
    assert.equal(await status(call(superAdmin, "DELETE", `/platform/tenants/${id}/notes/${note.id}`)), 404, "gone");
    assert.equal(await status(call(viewer, "DELETE", `/platform/tenants/${clinicA.organisationId}/notes/${other.id}`)), 404, "a note is only found under its organisation");
  });

  test("a tenant context can neither read nor write notes or status history", async () => {
    const [notes, history] = await runForTenant(clinicB.organisationId, () => Promise.all([
      prisma.organisationNote.count({ where: { organisationId: clinicB.organisationId } }),
      prisma.organisationStatusChange.count({ where: { organisationId: clinicB.organisationId } }),
    ]));
    assert.equal(notes + history, 0);
    await assert.rejects(runForTenant(clinicB.organisationId, () => prisma.organisationNote.create({ data: { organisationId: clinicB.organisationId, body: "sneaky" } })));
  });
});

describe("support owners and list filters", () => {
  test("a support owner must be an admin who can see the organisation", async () => {
    const scopedElsewhere = await adminWith({ permissions: ["tenants.view"], organisationIds: [clinicA.organisationId] });
    const noView = await adminWith({ permissions: ["system.view"] });
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/tenants/${clinicC.organisationId}`, { supportOwnerUserId: scopedElsewhere.userId })), 400);
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/tenants/${clinicC.organisationId}`, { supportOwnerUserId: noView.userId })), 400);
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/tenants/${clinicC.organisationId}`, { supportOwnerUserId: clinicC.userId })), 400, "not an admin at all");
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${clinicA.organisationId}`, { supportOwnerUserId: scopedElsewhere.userId }), "inside their scope");

    const mine = ok(await call(scopedElsewhere, "GET", "/platform/tenants?support=me"), "support=me").data.map((t: any) => t.id);
    assert.deepEqual(mine, [clinicA.organisationId]);
    const filters = ok(await call(superAdmin, "GET", "/platform/tenants/filters"), "filters");
    assert.ok(filters.supportOwners.some((o: any) => o.id === scopedElsewhere.userId));
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${clinicA.organisationId}`, { supportOwnerUserId: null }), "unassign");
  });

  test("filters narrow the list; unknown values are ignored", async () => {
    const byName = ok(await call(superAdmin, "GET", "/platform/tenants?q=OrgMgmt&sort=name"), "by name").data.map((t: any) => t.id);
    assert.deepEqual(byName, [clinicA.organisationId, clinicB.organisationId, clinicC.organisationId].filter((id) => byName.includes(id)));
    assert.ok(byName.length >= 3);
    ok(await call(superAdmin, "GET", "/platform/tenants?status=NOPE&sort=sideways&createdFrom=garbage&plan=xyz"), "bad filters are ignored");
    const future = ok(await call(superAdmin, "GET", `/platform/tenants?q=OrgMgmt&createdFrom=${new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)}`), "future").data;
    assert.equal(future.length, 0);
  });
});

describe("CSV export", () => {
  test("needs exports.run and tenants.view, is audited, and stays inside the admin's organisations", async () => {
    const viewer = await adminWith({ permissions: ["tenants.view"] });
    assert.equal(await status(call(viewer, "GET", "/platform/tenants/export")), 403);
    const exportOnly = await adminWith({ permissions: ["exports.run"] });
    assert.equal(await status(call(exportOnly, "GET", "/platform/tenants/export")), 403);

    const scoped = await adminWith({ permissions: ["tenants.view", "exports.run"], organisationIds: [clinicC.organisationId] });
    const result = await call(scoped, "GET", "/platform/tenants/export");
    assert.equal(result.status, 200, result.text);
    assert.match(result.headers.get("content-type") ?? "", /text\/csv/);
    assert.match(result.headers.get("content-disposition") ?? "", /attachment; filename="organisations-/);
    const lines = result.text.trim().split(/\r?\n/);
    assert.match(lines[0]!, /^id,name,status,/);
    assert.equal(lines.length, 2, "only the one organisation in scope");
    assert.ok(lines[1]!.startsWith(clinicC.organisationId));

    const audited = await runAsSystem(() => prisma.platformAuditLog.findFirst({ where: { action: "platform.organisations_exported", actorUserId: scoped.userId } }));
    assert.equal((audited?.metadata as { rows: number }).rows, 1);
  });
});

describe("bulk actions", () => {
  test("need a reason, skip what is already done, and report each organisation", async () => {
    const ids = [clinicA.organisationId, clinicC.organisationId];
    assert.equal(await status(call(superAdmin, "POST", "/platform/tenants/bulk", { action: "suspend", organisationIds: ids })), 400, "reason required");
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${clinicC.organisationId}`, { status: "SUSPENDED", reason: "Suspended first" }), "one already suspended");

    const result = ok(await call(superAdmin, "POST", "/platform/tenants/bulk", { action: "suspend", organisationIds: [...ids, randomUUID()], reason: "Fraud review batch" }), "bulk suspend");
    assert.deepEqual([result.done, result.skipped, result.failed], [1, 1, 1]);
    const history = await runAsSystem(() => prisma.organisationStatusChange.findFirstOrThrow({ where: { organisationId: clinicA.organisationId }, orderBy: { createdAt: "desc" } }));
    assert.equal(history.reason, "Fraud review batch");

    const back = ok(await call(superAdmin, "POST", "/platform/tenants/bulk", { action: "reactivate", organisationIds: ids, reason: "Review cleared" }), "bulk reactivate");
    assert.equal(back.done, 2);
    assert.equal(await status(call(superAdmin, "POST", "/platform/tenants/bulk", { action: "suspend", organisationIds: Array.from({ length: 51 }, randomUUID), reason: "Too many at once" })), 400, "at most 50");
  });

  test("a scoped admin's bulk action cannot reach other organisations", async () => {
    const scoped = await adminWith({ permissions: ["tenants.view", "tenants.manage"], organisationIds: [clinicA.organisationId] });
    const result = ok(await call(scoped, "POST", "/platform/tenants/bulk", { action: "suspend", organisationIds: [clinicA.organisationId, clinicB.organisationId], reason: "Scoped batch test" }), "scoped bulk");
    assert.deepEqual(result.results.find((r: any) => r.id === clinicB.organisationId), { id: clinicB.organisationId, outcome: "failed", message: "Not found" });
    const b = await runAsSystem(() => prisma.organisation.findUniqueOrThrow({ where: { id: clinicB.organisationId } }));
    assert.equal(b.status, "ACTIVE");
    assert.equal(await status(call(scoped, "GET", `/platform/tenants/${clinicB.organisationId}/timeline`)), 404);
    assert.equal(await status(call(scoped, "POST", `/platform/tenants/${clinicB.organisationId}/notes`, { body: "Out of scope" })), 404);
    ok(await call(superAdmin, "PATCH", `/platform/tenants/${clinicA.organisationId}`, { status: "ACTIVE", reason: "Undo scoped test" }), "reactivate");
  });
});
