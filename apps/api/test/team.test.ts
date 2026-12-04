// Team management: invitations, permissions from built-in and custom roles, privilege limits,
// team categories and shifts, and tenant isolation of all of them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { cleanupTenants, createMember, createTenant, trackUser, type Tenant } from "./fixtures.js";

let app: INestApplication;
let baseUrl: string;
let a: Tenant;
let b: Tenant;

type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string } | null, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}
const org = (tenant: Tenant, path = "") => `/organisations/${tenant.organisationId}${path}`;
function ok(result: Result, what: string) {
  assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
  return result.body;
}
const tokenFrom = (inviteUrl: string) => new URL(inviteUrl).searchParams.get("token")!;
const newEmail = () => `rls-test+${randomUUID()}@example.test`;

before(async () => {
  [a, b] = await Promise.all([createTenant("Alpha"), createTenant("Beta")]);
  process.env.NODE_ENV = "development"; // no email provider: invitations return their link
  delete process.env.EMAIL_FROM;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await app?.close();
  // Users created by invitations are not tracked by the fixtures; find them by their test address.
  const invited = await runAsSystem(() => prisma.user.findMany({ where: { email: { startsWith: "rls-test+" } }, select: { id: true } }));
  invited.forEach((u) => trackUser(u.id));
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("access and overview", () => {
  test("the owner has every permission and sees the catalogue", async () => {
    const access = ok(await call(a, "GET", org(a, "/access")), "access");
    assert.equal(access.role, "OWNER");
    assert.ok(access.permissions.includes("team.manage") && access.permissions.includes("settings.manage"));
    const overview = ok(await call(a, "GET", org(a, "/team")), "overview");
    assert.equal(overview.members.length, 1);
    assert.ok(overview.members[0].isYou);
    assert.ok(overview.permissionCatalog.length >= 10);
    assert.equal(overview.builtInRoles.length, 6);
  });
});

describe("invitations", () => {
  test("a new person is invited, sets a password, signs in and gets their role's access", async () => {
    const email = newEmail();
    const invite = ok(await call(a, "POST", org(a, "/team/members"), { fullName: "Priya Front Desk", email, role: "SUPPORT_EXECUTIVE", branchId: a.branchId }), "invite");
    assert.equal(invite.inviteSent, false);
    const token = tokenFrom(invite.inviteUrl);

    const listed = ok(await call(a, "GET", org(a, "/team")), "overview").members.find((m: any) => m.email === email);
    assert.equal(listed.status, "INVITED");
    assert.equal(listed.branch.id, a.branchId);

    // A pending invitation gives no access, and the placeholder password cannot be guessed.
    assert.equal((await call(null, "POST", "/auth/login", { email, password: "anything-at-all-123" })).status, 401);

    const lookup = ok(await call(null, "POST", "/invitations/lookup", { token }), "lookup");
    assert.equal(lookup.email, email);
    assert.equal(lookup.needsAccount, true);
    assert.equal((await call(null, "POST", "/invitations/accept", { token, fullName: "Priya R" })).status, 400, "a password is required");
    ok(await call(null, "POST", "/invitations/accept", { token, fullName: "Priya R", password: "a-strong-password-1" }), "accept");
    assert.equal((await call(null, "POST", "/invitations/accept", { token, fullName: "Priya R", password: "a-strong-password-1" })).status, 401, "a link works once");

    const login = await fetch(`${baseUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: "a-strong-password-1" }) });
    assert.ok(login.ok, `login: ${login.status}`);
    const member = { cookie: login.headers.get("set-cookie")!.split(";")[0]! };
    assert.equal(ok(await call(member, "GET", org(a, "/access")), "member access").role, "SUPPORT_EXECUTIVE");
    ok(await call(member, "POST", org(a, "/customers"), { fullName: "Walk-in Patient" }), "support can add customers");
    assert.equal((await call(member, "POST", org(a, "/branches"), { name: "Nope" })).status, 403);
    assert.equal((await call(member, "POST", org(a, "/team/members"), { fullName: "X", email: newEmail(), role: "ANALYST" })).status, 403);
  });

  test("someone who already has an account joins without a new password", async () => {
    const owner = await runAsSystem(() => prisma.user.findUniqueOrThrow({ where: { id: b.userId }, select: { email: true } }));
    const invite = ok(await call(a, "POST", org(a, "/team/members"), { fullName: "Beta Owner", email: owner.email, role: "ANALYST" }), "invite existing");
    const token = tokenFrom(invite.inviteUrl);
    assert.equal(ok(await call(null, "POST", "/invitations/lookup", { token }), "lookup").needsAccount, false);
    ok(await call(null, "POST", "/invitations/accept", { token }), "accept");
    assert.equal(ok(await call(b, "GET", org(a, "/access")), "B owner in A").role, "ANALYST");
    assert.equal((await call(a, "POST", org(a, "/team/members"), { fullName: "Beta Owner", email: owner.email, role: "ANALYST" })).status, 409, "no duplicate membership");
  });

  test("resending replaces the link", async () => {
    const invite = ok(await call(a, "POST", org(a, "/team/members"), { fullName: "Late Joiner", email: newEmail(), role: "SALES_MANAGER" }), "invite");
    const resent = ok(await call(a, "POST", org(a, `/team/members/${invite.memberId}/resend-invite`)), "resend");
    assert.equal((await call(null, "POST", "/invitations/lookup", { token: tokenFrom(invite.inviteUrl) })).status, 401);
    ok(await call(null, "POST", "/invitations/lookup", { token: tokenFrom(resent.inviteUrl) }), "new link works");
  });
});

describe("custom roles", () => {
  test("permissions come from the custom role and changes apply at once", async () => {
    const role = ok(await call(a, "POST", org(a, "/team/roles"), { name: "Viewer plus export", permissions: ["customers.export"] }), "create role");
    const member = await createMember(a, "CUSTOM", role.id);
    ok(await call(member, "GET", org(a, "/customers")), "can read");
    ok(await call(member, "GET", org(a, "/customers/export")), "can export");
    assert.equal((await call(member, "POST", org(a, "/customers"), { fullName: "Blocked" })).status, 403, "read-only without records.write");

    ok(await call(a, "PATCH", org(a, `/team/roles/${role.id}`), { permissions: ["customers.export", "records.write"] }), "grant records.write");
    ok(await call(member, "POST", org(a, "/customers"), { fullName: "Now allowed" }), "can write after the change");
    assert.equal((await call(member, "DELETE", org(a, `/customers/${randomUUID()}`))).status, 403, "still no delete permission");

    assert.equal((await call(a, "DELETE", org(a, `/team/roles/${role.id}`))).status, 409, "role in use cannot be deleted");
    assert.equal((await call(a, "POST", org(a, "/team/roles"), { name: "Bad", permissions: ["everything"] })).status, 400);
    assert.equal((await call(a, "POST", org(a, "/team/roles"), { name: "Viewer plus export", permissions: [] })).status, 409);
  });

  test("only owners manage roles", async () => {
    const admin = await createMember(a, "ADMIN");
    assert.equal((await call(admin, "POST", org(a, "/team/roles"), { name: "Admin made", permissions: [] })).status, 403);
  });
});

describe("privilege limits", () => {
  test("a team manager cannot hand out more than they have", async () => {
    const role = ok(await call(a, "POST", org(a, "/team/roles"), { name: "HR", permissions: ["team.manage", "records.write"] }), "HR role");
    const hr = await createMember(a, "CUSTOM", role.id);
    ok(await call(hr, "POST", org(a, "/team/members"), { fullName: "Desk", email: newEmail(), role: "SUPPORT_EXECUTIVE" }), "HR can invite support");
    for (const assigned of ["ADMIN", "OWNER", "MARKETING_MANAGER"]) {
      assert.equal((await call(hr, "POST", org(a, "/team/members"), { fullName: "Too much", email: newEmail(), role: assigned })).status, 403, `HR gave ${assigned}`);
    }
    const ownerMembership = ok(await call(a, "GET", org(a, "/team")), "overview").members.find((m: any) => m.isYou);
    assert.equal((await call(hr, "PATCH", org(a, `/team/members/${ownerMembership.id}`), { status: "SUSPENDED" })).status, 403, "cannot touch the owner");
  });

  test("no one changes their own access, and the last owner stays", async () => {
    const overview = ok(await call(a, "GET", org(a, "/team")), "overview");
    const me = overview.members.find((m: any) => m.isYou);
    assert.equal((await call(a, "PATCH", org(a, `/team/members/${me.id}`), { role: "ADMIN" })).status, 403);
    assert.equal((await call(a, "DELETE", org(a, `/team/members/${me.id}`))).status, 403);
    const coOwner = await createMember(a, "OWNER");
    assert.equal((await call(coOwner, "PATCH", org(a, `/team/members/${me.id}`), { role: "ADMIN" })).status, 200, "another owner can demote");
    assert.equal((await call(a, "PATCH", org(a, `/team/members/${coOwner.membershipId}`), { role: "ADMIN" })).status, 403, "a former owner cannot");
    assert.equal((await call(coOwner, "PATCH", org(a, `/team/members/${me.id}`), { role: "OWNER" })).status, 200, "restore");
    assert.equal((await call(a, "PATCH", org(a, `/team/members/${coOwner.membershipId}`), { role: "ADMIN" })).status, 200);
  });

  test("a suspended member loses access", async () => {
    const support = await createMember(a, "SUPPORT_EXECUTIVE");
    ok(await call(support, "GET", org(a, "/customers")), "before");
    ok(await call(a, "PATCH", org(a, `/team/members/${support.membershipId}`), { status: "SUSPENDED" }), "suspend");
    assert.equal((await call(support, "GET", org(a, "/customers"))).status, 403);
    ok(await call(a, "PATCH", org(a, `/team/members/${support.membershipId}`), { status: "ACTIVE" }), "reactivate");
    ok(await call(support, "GET", org(a, "/customers")), "after");
  });
});

describe("categories and shifts", () => {
  test("members are grouped and scheduled", async () => {
    const category = ok(await call(a, "POST", org(a, "/team/categories"), { name: "Front desk", color: "mint" }), "category");
    const shift = ok(await call(a, "POST", org(a, "/team/shifts"), { name: "Morning", startTime: "09:00", endTime: "13:00", days: [1, 2, 3, 4, 5, 6, 1], branchId: a.branchId }), "shift");
    assert.deepEqual(shift.days, [1, 2, 3, 4, 5, 6]);
    assert.equal((await call(a, "POST", org(a, "/team/shifts"), { name: "Bad", startTime: "25:00", endTime: "13:00", days: [1] })).status, 400);
    assert.equal((await call(a, "POST", org(a, "/team/shifts"), { name: "No days", startTime: "09:00", endTime: "13:00", days: [] })).status, 400);

    const support = await createMember(a, "SUPPORT_EXECUTIVE");
    ok(await call(a, "PATCH", org(a, `/team/members/${support.membershipId}`), { teamCategoryId: category.id, shiftIds: [shift.id, shift.id] }), "assign");
    let row = ok(await call(a, "GET", org(a, "/team")), "overview").members.find((m: any) => m.id === support.membershipId);
    assert.equal(row.category.name, "Front desk");
    assert.deepEqual(row.shiftIds, [shift.id]);

    ok(await call(a, "DELETE", org(a, `/team/categories/${category.id}`)), "delete category");
    ok(await call(a, "DELETE", org(a, `/team/shifts/${shift.id}`)), "delete shift");
    row = ok(await call(a, "GET", org(a, "/team")), "overview").members.find((m: any) => m.id === support.membershipId);
    assert.equal(row.category, null, "member stays, without a category");
    assert.deepEqual(row.shiftIds, []);
  });
});

describe("tenant isolation", () => {
  test("another organisation's roles, categories, shifts and members are out of reach", async () => {
    const role = ok(await call(a, "POST", org(a, "/team/roles"), { name: "Alpha only", permissions: [] }), "role");
    const category = ok(await call(a, "POST", org(a, "/team/categories"), { name: "Alpha group" }), "category");
    const shift = ok(await call(a, "POST", org(a, "/team/shifts"), { name: "Alpha shift", startTime: "10:00", endTime: "18:00", days: [1] }), "shift");
    const alphaMember = await createMember(a, "SUPPORT_EXECUTIVE");

    const bOverview = ok(await call(b, "GET", org(b, "/team")), "B overview");
    for (const value of [role.id, category.id, shift.id, alphaMember.membershipId, alphaMember.email]) assert.ok(!JSON.stringify(bOverview).includes(value), `B saw ${value}`);

    for (const ref of [{ role: "CUSTOM", customRoleId: role.id }, { role: "ANALYST", teamCategoryId: category.id }, { role: "ANALYST", shiftIds: [shift.id] }, { role: "ANALYST", branchId: a.branchId }]) {
      assert.equal((await call(b, "POST", org(b, "/team/members"), { fullName: "X", email: newEmail(), ...ref })).status, 400, `B used A's ${Object.keys(ref).join("/")}`);
    }
    assert.equal((await call(b, "PATCH", org(b, `/team/members/${alphaMember.membershipId}`), { status: "SUSPENDED" })).status, 404);
    assert.equal((await call(b, "DELETE", org(b, `/team/members/${alphaMember.membershipId}`))).status, 404);
    for (const path of [`/team/roles/${role.id}`, `/team/categories/${category.id}`, `/team/shifts/${shift.id}`]) {
      assert.equal((await call(b, "DELETE", org(b, path))).status, 404, `B deleted A's ${path}`);
    }
    assert.equal((await call(b, "POST", org(a, "/team/members"), { fullName: "X", email: newEmail(), role: "ANALYST" })).status, 403, "B's owner is only an analyst in A");
  });
});
