// The admin team: the admins.manage permission and its limits (no self-escalation), admins limited
// to some organisations, temporary access, and invitations by email.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem } from "@zyva/database";
import { createApp } from "../src/app.js";
import { decryptSecret, encryptSecret } from "../src/modules/core/crypto.js";
import { hashPassword } from "../src/modules/core/password.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { cleanupTenants, createTenant, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
const IP_HEADER = "x-test-client-ip";

let app: INestApplication;
let baseUrl: string;
let lastOctet = 0;
const freshIp = () => `10.67.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;

type Who = { cookie: string; ip?: string } | null;
type Result = { status: number; body: any; text: string; cookies: string[] };
async function call(who: Who, method: string, path: string, body?: unknown, ip?: string): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), [IP_HEADER]: ip ?? who?.ip ?? freshIp() },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text, cookies: response.headers.getSetCookie() };
}
function ok(result: Result, what: string) {
  assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
  return result.body;
}
const status = async (promise: Promise<Result>) => (await promise).status;

async function role(permissions: string[]) {
  const created = await runAsSystem(() => prisma.platformRole.create({ data: { name: `Team test ${randomUUID().slice(0, 8)}`, permissions } }));
  trackPlatformRole(created.id);
  return created.id;
}

const email = () => `rls-test+${randomUUID()}@${DOMAIN}`;

/** A signed-in admin (two-step verification on). */
async function adminWith(options: { superAdmin?: boolean; permissions?: string[]; organisationIds?: string[] }) {
  const address = email();
  const secret = newTotpSecret();
  const passwordHash = await hashPassword(PASSWORD);
  const user = await runAsSystem(() => prisma.user.create({ data: {
    email: address, emailNormalized: address, fullName: "Team Admin", passwordHash, emailVerifiedAt: new Date(),
    mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaEnabledAt: new Date(),
  } }));
  trackUser(user.id);
  const roleId = options.permissions ? await role(options.permissions) : null;
  const admin = await runAsSystem(() => prisma.platformAdmin.create({ data: {
    userId: user.id, superAdmin: options.superAdmin ?? false, roleId,
    ...(options.organisationIds ? { scopes: { create: options.organisationIds.map((organisationId) => ({ organisationId })) } } : {}),
  } }));
  const ip = freshIp();
  const signedIn = await signIn(address, secret, ip);
  return { ...signedIn, ip, userId: user.id, adminId: admin.id, email: address, secret };
}

async function signIn(address: string, secret: string, ip = freshIp()) {
  const first = ok(await call(null, "POST", "/platform/auth/login", { email: address, password: PASSWORD }, ip), "admin login");
  const second = await call(null, "POST", "/platform/auth/mfa/verify", { mfaToken: first.mfaToken, code: hotp(base32Decode(secret), currentStep()) }, ip);
  ok(second, "admin mfa");
  return { cookie: second.cookies.find((c) => c.startsWith("zyva_admin_session="))!.split(";")[0]!, ip };
}

/** The invitation link's token, read from the queued email (as the worker would). */
async function invitationToken(invitationId: string) {
  const job = await runAsSystem(() => prisma.outboxJob.findFirst({ where: { type: "email.platform_invitation", payload: { path: ["invitationId"], equals: invitationId } } }));
  assert.ok(job, "an invitation email is queued");
  return decryptSecret("job-token", (job.payload as { tokenEnc: string }).tokenEnc);
}

let superAdmin: Awaited<ReturnType<typeof adminWith>>;
let clinicA: Tenant;
let clinicB: Tenant;

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  process.env.EMAIL_FROM ??= "no-reply@zyva-admin.test";
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  superAdmin = await adminWith({ superAdmin: true });
  clinicA = await createTenant("TeamScopeA");
  clinicB = await createTenant("TeamScopeB");
});

after(async () => {
  await app?.close();
  await cleanupTenants();
  delete process.env.CLIENT_IP_HEADER;
  await prisma.$disconnect();
});

describe("managing the admin team without being a super admin", () => {
  test("admins.manage can give at most what it holds, and never touch itself or super admins", async () => {
    const manager = await adminWith({ permissions: ["admins.manage", "tenants.view", "users.view"] });
    const team = ok(await call(manager, "GET", "/platform/admins"), "team overview");
    assert.equal(team.canGrant.superAdmin, false);
    assert.equal(team.canGrant.editRoles, false);
    assert.equal(team.admins.find((a: any) => a.userId === manager.userId).manageable, false, "not themselves");
    assert.equal(team.admins.find((a: any) => a.userId === superAdmin.userId).manageable, false, "not a super admin");

    const smaller = await role(["tenants.view"]);
    const bigger = await role(["tenants.view", "settings.manage"]);
    assert.equal(await status(call(manager, "POST", "/platform/admin-invitations", { email: email(), superAdmin: true })), 403, "cannot invite a super admin");
    assert.equal(await status(call(manager, "POST", "/platform/admin-invitations", { email: email(), roleId: bigger })), 403, "cannot give a permission it lacks");
    const invited = ok(await call(manager, "POST", "/platform/admin-invitations", { email: email(), roleId: smaller }), "invite within its permissions");
    assert.equal(invited.inviteSent, true);

    assert.equal(await status(call(manager, "PATCH", `/platform/admins/${manager.adminId}`, { roleId: bigger })), 403, "cannot change its own access");
    assert.equal(await status(call(manager, "PATCH", `/platform/admins/${superAdmin.adminId}`, { status: "SUSPENDED" })), 403, "cannot suspend a super admin");
    assert.equal(await status(call(manager, "DELETE", `/platform/admins/${superAdmin.adminId}`)), 403, "cannot remove a super admin");
    assert.equal(await status(call(manager, "POST", "/platform/roles", { name: `Escalate ${randomUUID().slice(0, 6)}`, permissions: ["settings.manage"] })), 403, "roles are for super admins");

    const junior = await adminWith({ permissions: ["tenants.view"] });
    assert.equal(await status(call(manager, "PATCH", `/platform/admins/${junior.adminId}`, { roleId: bigger })), 403, "cannot raise someone above itself");
    ok(await call(manager, "PATCH", `/platform/admins/${junior.adminId}`, { organisationIds: [clinicA.organisationId] }), "can limit a junior admin");
    const senior = await adminWith({ permissions: ["tenants.view", "settings.manage"] });
    assert.equal(await status(call(manager, "PATCH", `/platform/admins/${senior.adminId}`, { status: "SUSPENDED" })), 403, "cannot act on someone with more rights");

    assert.equal(await status(call(junior, "GET", "/platform/admins")), 403, "the team needs admins.manage");
  });

  test("super admins cannot be limited or temporary, and only super admins make them", async () => {
    const someone = await adminWith({ permissions: ["tenants.view"] });
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/admins/${someone.adminId}`, { superAdmin: true, organisationIds: [clinicA.organisationId] })), 200, "promotion clears the limits");
    const promoted = await runAsSystem(() => prisma.platformAdmin.findUniqueOrThrow({ where: { id: someone.adminId }, include: { scopes: true } }));
    assert.equal(promoted.superAdmin, true);
    assert.equal(promoted.scopes.length, 0);
    assert.equal(await status(call(superAdmin, "POST", "/platform/admin-invitations", { email: email(), superAdmin: true, accessExpiresAt: new Date(Date.now() + 86_400_000).toISOString() })), 400);
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/admins/${superAdmin.adminId}`, { superAdmin: false, roleId: await role(["tenants.view"]) })), 403, "nobody changes their own access");
  });
});

describe("admins limited to some organisations", () => {
  test("see and act only inside their organisations", async () => {
    const support = await adminWith({ permissions: ["tenants.view", "tenants.manage", "tenants.enter", "users.view", "users.manage", "audit.view", "settings.manage"], organisationIds: [clinicA.organisationId] });
    const me = ok(await call(support, "GET", "/platform/auth/me"), "me");
    assert.deepEqual(me.scope.organisationIds, [clinicA.organisationId]);
    assert.ok(!me.permissions.includes("audit.view") && !me.permissions.includes("settings.manage"), "platform-wide permissions are dropped");

    const listed = ok(await call(support, "GET", "/platform/tenants"), "tenants").data.map((t: any) => t.id);
    assert.deepEqual(listed, [clinicA.organisationId]);
    ok(await call(support, "GET", `/platform/tenants/${clinicA.organisationId}`), "own organisation");
    assert.equal(await status(call(support, "GET", `/platform/tenants/${clinicB.organisationId}`)), 404);
    assert.equal(await status(call(support, "PATCH", `/platform/tenants/${clinicB.organisationId}`, { status: "SUSPENDED", reason: "should not work" })), 404);
    assert.equal(await status(call(support, "POST", `/platform/tenants/${clinicB.organisationId}/access`, { reason: "Ticket 1234 for testing", minutes: 15 })), 404);
    assert.equal(await status(call(support, "POST", "/platform/tenants", { name: "New Clinic", ownerName: "Owner", ownerEmail: "owner@example.test" })), 403);

    const users = ok(await call(support, "GET", "/platform/users?status=all"), "users").data.map((u: any) => u.id);
    assert.ok(users.includes(clinicA.userId) && !users.includes(clinicB.userId));
    assert.ok(!users.includes(superAdmin.userId), "admins are never in a scope");
    ok(await call(support, "GET", `/platform/users/${clinicA.userId}`), "member of own organisation");
    assert.equal(await status(call(support, "GET", `/platform/users/${clinicB.userId}`)), 404);
    assert.equal(await status(call(support, "POST", `/platform/users/${clinicB.userId}/logout`)), 404);

    const overview = ok(await call(support, "GET", "/platform/dashboard"), "overview");
    assert.equal(overview.scoped, true);
    assert.equal(overview.tenants.total, 1);
    assert.equal(overview.revenue, null, "no platform-wide figures");
    assert.equal(await status(call(support, "GET", "/platform/audit")), 403);
    assert.equal(await status(call(support, "PATCH", "/platform/settings", { registrationOpen: true })), 403);
  });

  test("changing an admin's access ends the workspaces they have open", async () => {
    const support = await adminWith({ permissions: ["tenants.view", "tenants.enter"], organisationIds: [clinicA.organisationId] });
    ok(await call(support, "POST", `/platform/tenants/${clinicA.organisationId}/access`, { reason: "Ticket 4321 for testing", minutes: 15 }), "enter");
    ok(await call(superAdmin, "PATCH", `/platform/admins/${support.adminId}`, { organisationIds: [clinicB.organisationId] }), "move to another organisation");
    const live = await runAsSystem(() => prisma.tenantAccessGrant.count({ where: { userId: support.userId, endedAt: null } }));
    assert.equal(live, 0);
    assert.equal(await status(call(support, "GET", `/platform/tenants/${clinicA.organisationId}`)), 404, "the new scope applies at once");
  });
});

describe("temporary admin access", () => {
  test("ends at its end date: requests and sign-in are refused", async () => {
    const temp = await adminWith({ permissions: ["tenants.view"] });
    assert.equal(await status(call(superAdmin, "PATCH", `/platform/admins/${temp.adminId}`, { accessExpiresAt: new Date(Date.now() - 60_000).toISOString() })), 400, "an end date must be in the future");
    ok(await call(superAdmin, "PATCH", `/platform/admins/${temp.adminId}`, { accessExpiresAt: new Date(Date.now() + 86_400_000).toISOString() }), "set an end date");
    ok(await call(temp, "GET", "/platform/tenants"), "works before the end");
    await runAsSystem(() => prisma.platformAdmin.update({ where: { id: temp.adminId }, data: { accessExpiresAt: new Date(Date.now() - 1000) } }));
    assert.equal(await status(call(temp, "GET", "/platform/tenants")), 401);
    const login = await call(null, "POST", "/platform/auth/login", { email: temp.email, password: PASSWORD });
    assert.notEqual(login.status, 200, "cannot sign in again");
    const team = ok(await call(superAdmin, "GET", "/platform/admins"), "team");
    assert.equal(team.admins.find((a: any) => a.id === temp.adminId).blockedBy, "access expired");
  });
});

describe("admin team invitations", () => {
  test("a new person accepts once and becomes an admin with the invited access", async () => {
    const roleId = await role(["tenants.view"]);
    const address = email();
    const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const { id } = ok(await call(superAdmin, "POST", "/platform/admin-invitations", { email: address, roleId, organisationIds: [clinicA.organisationId], accessExpiresAt: until }), "invite");
    const token = await invitationToken(id);
    const offer = ok(await call(null, "GET", `/platform/auth/invitation?token=${encodeURIComponent(token)}`), "read invitation");
    assert.equal(offer.email, address);
    assert.equal(offer.accountExists, false);
    assert.equal(offer.limitedToOrganisations, 1);

    assert.equal(await status(call(null, "POST", "/platform/auth/invitation/accept", { token, password: PASSWORD })), 400, "a new account needs a name");
    assert.equal(await status(call(null, "POST", "/platform/auth/invitation/accept", { token, password: "short", fullName: "New Admin" })), 400, "and a proper password");
    const accepted = ok(await call(null, "POST", "/platform/auth/invitation/accept", { token, password: PASSWORD, fullName: "New Admin" }), "accept");
    assert.equal(accepted.mfaSetupRequired, true);
    const user = await runAsSystem(() => prisma.user.findUniqueOrThrow({ where: { emailNormalized: address }, include: { platformAdmin: { include: { scopes: true } } } }));
    trackUser(user.id);
    assert.ok(user.emailVerifiedAt, "the link proved the address");
    assert.equal(user.platformAdmin?.roleId, roleId);
    assert.deepEqual(user.platformAdmin?.scopes.map((s) => s.organisationId), [clinicA.organisationId]);
    assert.equal(user.platformAdmin?.accessExpiresAt?.toISOString(), until);

    assert.equal(await status(call(null, "POST", "/platform/auth/invitation/accept", { token, password: PASSWORD, fullName: "Again" })), 400, "single use");
    const login = ok(await call(null, "POST", "/platform/auth/login", { email: address, password: PASSWORD }), "first admin sign-in");
    assert.ok(login.mfaToken, "continues to two-step setup");
  });

  test("an existing account proves its password; replaced, withdrawn and expired links stop working", async () => {
    const roleId = await role(["tenants.view"]);
    const address = email();
    const existing = await runAsSystem(async () => prisma.user.create({ data: { email: address, emailNormalized: address, fullName: "Existing Person", passwordHash: await hashPassword(PASSWORD) } }));
    trackUser(existing.id);

    const first = ok(await call(superAdmin, "POST", "/platform/admin-invitations", { email: address, roleId }), "invite");
    const firstToken = await invitationToken(first.id);
    const second = ok(await call(superAdmin, "POST", "/platform/admin-invitations", { email: address, roleId }), "invite again");
    assert.equal(await status(call(null, "GET", `/platform/auth/invitation?token=${encodeURIComponent(firstToken)}`)), 400, "the earlier link is replaced");
    const token = await invitationToken(second.id);
    assert.equal(ok(await call(null, "GET", `/platform/auth/invitation?token=${encodeURIComponent(token)}`), "offer").accountExists, true);
    assert.equal(await status(call(null, "POST", "/platform/auth/invitation/accept", { token, password: "Wrong-password-123" })), 401);
    ok(await call(null, "POST", "/platform/auth/invitation/accept", { token, password: PASSWORD }), "accept with the account's password");
    const admin = await runAsSystem(() => prisma.platformAdmin.findUnique({ where: { userId: existing.id } }));
    assert.ok(admin, "became an admin");

    const third = ok(await call(superAdmin, "POST", "/platform/admin-invitations", { email: email(), roleId }), "invite someone else");
    const thirdToken = await invitationToken(third.id);
    assert.equal(await status(call(superAdmin, "DELETE", `/platform/admin-invitations/${third.id}`)), 204);
    assert.equal(await status(call(null, "POST", "/platform/auth/invitation/accept", { token: thirdToken, password: PASSWORD, fullName: "Too Late" })), 400, "withdrawn");

    const fourth = ok(await call(superAdmin, "POST", "/platform/admin-invitations", { email: email(), roleId }), "invite once more");
    const fourthToken = await invitationToken(fourth.id);
    await runAsSystem(() => prisma.platformAdminInvitation.update({ where: { id: fourth.id }, data: { expiresAt: new Date(Date.now() - 1000) } }));
    assert.equal(await status(call(null, "POST", "/platform/auth/invitation/accept", { token: fourthToken, password: PASSWORD, fullName: "Too Late" })), 400, "expired");
  });

  test("an invitation cannot pass on rights its sender has lost", async () => {
    const manager = await adminWith({ permissions: ["admins.manage", "tenants.view"] });
    const { id } = ok(await call(manager, "POST", "/platform/admin-invitations", { email: email(), roleId: await role(["tenants.view"]) }), "invite");
    const token = await invitationToken(id);
    ok(await call(superAdmin, "PATCH", `/platform/admins/${manager.adminId}`, { status: "SUSPENDED" }), "suspend the sender");
    assert.equal(await status(call(null, "POST", "/platform/auth/invitation/accept", { token, password: PASSWORD, fullName: "Nobody" })), 400);
  });

  test("invitations only go to the admin email domain", async () => {
    assert.equal(await status(call(superAdmin, "POST", "/platform/admin-invitations", { email: `rls-test+${randomUUID()}@example.test`, roleId: await role(["tenants.view"]) })), 403);
  });
});
