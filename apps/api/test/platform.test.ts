// Platform administration: admin console sign-in (domain lock, mandatory two-step verification,
// IP allow-list, idle timeout), admin roles and the "at least one super admin" rule, organisation
// management, feature switches, plan limits, switching into an organisation, user management, and
// the platform tables' row-level security and append-only audit.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma, runAsSystem, runForTenant } from "@zyva/database";
import { createApp } from "../src/app.js";
import { assertSuperAdminRemains } from "../src/modules/platform/platform-admins.service.js";
import { encryptSecret } from "../src/modules/core/crypto.js";
import { forgetFeatureDefaults } from "../src/modules/core/features.js";
import { hashPassword } from "../src/modules/core/password.js";
import { base32Decode, currentStep, hotp, newTotpSecret } from "../src/modules/core/totp.js";
import { cleanupTenants, createMember, createTenant, trackOrganisation, trackPlan, trackPlatformRole, trackUser, type Tenant } from "./fixtures.js";

const DOMAIN = "zyva-admin.test";
const PASSWORD = "Platform-test-password-1";
let app: INestApplication;
let baseUrl: string;
let a: Tenant;
let b: Tenant;

type Who = { cookie: string } | null;
type Result = { status: number; body: any; text: string; cookies: string[] };
// Sign-in routes allow 5 attempts a minute per client: each test sign-in comes from its own address.
const IP_HEADER = "x-test-client-ip";
let lastOctet = 0;
const freshIp = () => `10.77.${Math.floor(++lastOctet / 250)}.${(lastOctet % 250) + 1}`;
async function call(who: Who, method: string, path: string, body?: unknown, ip?: string): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(who ? { cookie: who.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(ip ? { [IP_HEADER]: ip } : {}) },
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
const cookieFrom = (result: Result, name: string) => {
  const raw = result.cookies.find((c) => c.startsWith(`${name}=`));
  assert.ok(raw, `expected a ${name} cookie, got ${result.cookies.join(" | ")}`);
  return { cookie: raw.split(";")[0]! };
};
/** The current TOTP code (each test person signs in once, so no time step is reused). */
const nextCode = (secret: string) => hotp(base32Decode(secret), currentStep());

type Person = { userId: string; email: string; secret: string | null };
async function createPerson(options: { domain?: string; mfa?: boolean; superAdmin?: boolean; roleId?: string | null; admin?: boolean } = {}): Promise<Person> {
  const email = `rls-test+${randomUUID()}@${options.domain ?? DOMAIN}`;
  const secret = options.mfa === false ? null : newTotpSecret();
  const passwordHash = await hashPassword(PASSWORD);
  const user = await runAsSystem(() => prisma.user.create({ data: {
    email, emailNormalized: email, fullName: "Platform Tester", passwordHash, emailVerifiedAt: new Date(),
    ...(secret ? { mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaEnabledAt: new Date() } : {}),
  } }));
  trackUser(user.id);
  if (options.admin !== false) {
    await runAsSystem(() => prisma.platformAdmin.create({ data: { userId: user.id, superAdmin: options.superAdmin ?? false, roleId: options.roleId ?? null } }));
  }
  return { userId: user.id, email, secret };
}

/** Full admin console sign-in: password, then a code. */
async function adminSignIn(person: Person) {
  const ip = freshIp();
  const first = ok(await call(null, "POST", "/platform/auth/login", { email: person.email, password: PASSWORD }, ip), "admin login");
  assert.equal(first.mfaRequired, true);
  const second = await call(null, "POST", "/platform/auth/mfa/verify", { mfaToken: first.mfaToken, code: nextCode(person.secret!) }, ip);
  ok(second, "admin mfa");
  return cookieFrom(second, "zyva_admin_session");
}

let superA: Person;
let superCookie: { cookie: string };

before(async () => {
  process.env.SUPER_ADMIN_EMAIL_DOMAIN = DOMAIN;
  process.env.CLIENT_IP_HEADER = IP_HEADER;
  delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  process.env.NODE_ENV = "development"; // no email provider: invitations and resets return their link
  delete process.env.EMAIL_FROM;
  [a, b] = await Promise.all([createTenant("Alpha"), createTenant("Beta")]);
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  superA = await createPerson({ superAdmin: true });
  superCookie = await adminSignIn(superA);
});

after(async () => {
  await app?.close();
  const created = await runAsSystem(() => prisma.user.findMany({ where: { email: { startsWith: "rls-test+" } }, select: { id: true } }));
  created.forEach((u) => trackUser(u.id));
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("admin console sign-in", () => {
  test("a super admin signs in with password and code; the admin cookie is useless in the workspace", async () => {
    const me = ok(await call(superCookie, "GET", "/platform/auth/me"), "me");
    assert.equal(me.superAdmin, true);
    assert.ok(me.permissions.includes("tenants.manage"));
    // Same token presented as a workspace session: refused.
    const token = superCookie.cookie.split("=")[1];
    assert.equal((await call({ cookie: `zyva_session=${token}` }, "GET", "/auth/me")).status, 401);
  });

  test("only accounts on the admin domain get in, even with an admin record", async () => {
    const outsider = await createPerson({ domain: "example.test", superAdmin: true });
    const result = await call(null, "POST", "/platform/auth/login", { email: outsider.email, password: PASSWORD }, freshIp());
    assert.equal(result.status, 403);
    // And a super admin cannot add one either.
    assert.equal((await call(superCookie, "POST", "/platform/admins", { email: outsider.email, superAdmin: true })).status, 403);
  });

  test("a workspace user is not let in, and their session does not open admin routes", async () => {
    const owner = await runAsSystem(() => prisma.user.findUniqueOrThrow({ where: { id: a.userId } }));
    assert.equal((await call(null, "POST", "/platform/auth/login", { email: owner.email, password: "wrong-password-123" }, freshIp())).status, 401);
    assert.equal((await call(a, "GET", "/platform/dashboard")).status, 401);
    const token = a.cookie.split("=")[1];
    assert.equal((await call({ cookie: `zyva_admin_session=${token}` }, "GET", "/platform/dashboard")).status, 401);
  });

  test("an admin without two-step verification must set it up before getting a session", async () => {
    const fresh = await createPerson({ superAdmin: false, mfa: false, roleId: null });
    const first = ok(await call(null, "POST", "/platform/auth/login", { email: fresh.email, password: PASSWORD }, freshIp()), "login");
    assert.equal(first.mfaSetupRequired, true);
    assert.equal(first.mfaRequired, undefined);
    // The setup token is not a sign-in code: verify refuses it without a configured factor.
    const setup = ok(await call(null, "POST", "/platform/auth/mfa/setup", { mfaToken: first.mfaToken }), "setup");
    assert.ok(setup.secret && setup.qrDataUrl.startsWith("data:image/png"));
    const enabled = await call(null, "POST", "/platform/auth/mfa/enable", { mfaToken: first.mfaToken, code: hotp(base32Decode(setup.secret), currentStep()) });
    const body = ok(enabled, "enable");
    assert.equal(body.recoveryCodes.length, 10);
    const cookie = cookieFrom(enabled, "zyva_admin_session");
    // No role: the dashboard works, organisation lists do not.
    ok(await call(cookie, "GET", "/platform/dashboard"), "dashboard");
    assert.equal((await call(cookie, "GET", "/platform/tenants")).status, 403);
  });

  test("the IP allow-list blocks sign-in and requests from other addresses", async () => {
    process.env.PLATFORM_ADMIN_IP_ALLOWLIST = "10.9.9.0/24, 2001:db8::1";
    try {
      assert.equal((await call(superCookie, "GET", "/platform/dashboard")).status, 403);
      assert.equal((await call(null, "POST", "/platform/auth/login", { email: superA.email, password: PASSWORD })).status, 403);
    } finally {
      process.env.PLATFORM_ADMIN_IP_ALLOWLIST = "127.0.0.1, ::1";
    }
    ok(await call(superCookie, "GET", "/platform/dashboard"), "allowed address");
    delete process.env.PLATFORM_ADMIN_IP_ALLOWLIST;
  });

  test("an idle admin session ends", async () => {
    const other = await createPerson({ superAdmin: true });
    const cookie = await adminSignIn(other);
    await runAsSystem(() => prisma.session.updateMany({ where: { userId: other.userId, platform: true }, data: { lastSeenAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } }));
    const result = await call(cookie, "GET", "/platform/dashboard");
    assert.equal(result.status, 401);
    assert.match(result.body.message, /inactivity/);
  });

  test("sign-ins, failed and successful, are in the history", async () => {
    await call(null, "POST", "/platform/auth/login", { email: superA.email, password: "not-the-password-1" }, freshIp());
    const page = ok(await call(superCookie, "GET", `/platform/logins?userId=${superA.userId}`), "logins");
    assert.ok(page.data.some((e: any) => !e.success && e.reason === "bad_password" && e.platform));
    assert.ok(page.data.some((e: any) => e.success && e.platform));
  });
});

describe("platform admins and roles", () => {
  test("a role limits what an admin can do; admin management is for super admins only", async () => {
    const role = ok(await call(superCookie, "POST", "/platform/roles", { name: `Support ${randomUUID().slice(0, 6)}`, permissions: ["tenants.view", "users.view"] }), "role");
    trackPlatformRole(role.id);
    const support = await createPerson({ roleId: role.id });
    const cookie = await adminSignIn(support);
    ok(await call(cookie, "GET", "/platform/tenants"), "view tenants");
    assert.equal((await call(cookie, "PATCH", `/platform/tenants/${a.organisationId}`, { name: "Renamed by support" })).status, 403);
    assert.equal((await call(cookie, "GET", "/platform/admins")).status, 403);
    assert.equal((await call(cookie, "POST", "/platform/roles", { name: "Escalate", permissions: ["tenants.manage"] })).status, 403);
    // A role still in use cannot be deleted.
    assert.equal((await call(superCookie, "DELETE", `/platform/roles/${role.id}`)).status, 409);
  });

  test("there is always at least one active super admin", async () => {
    // Make superA the only active super admin among these, then try to take that away.
    const second = await createPerson({ superAdmin: true });
    const secondCookie = await adminSignIn(second);
    const overview = ok(await call(superCookie, "GET", "/platform/admins"), "admins");
    const secondAdmin = overview.admins.find((x: any) => x.userId === second.userId);
    // superA demotes the second super admin: fine, superA remains.
    const role = ok(await call(superCookie, "POST", "/platform/roles", { name: `Viewer ${randomUUID().slice(0, 6)}`, permissions: ["tenants.view"] }), "role");
    trackPlatformRole(role.id);
    ok(await call(superCookie, "PATCH", `/platform/admins/${secondAdmin.id}`, { superAdmin: false, roleId: role.id }), "demote");
    assert.equal((await call(secondCookie, "GET", "/platform/admins")).status, 401, "demotion ends their admin sessions");
    // Every other super admin in this database is suspended for the check, then put back.
    const others = await runAsSystem(() => prisma.platformAdmin.findMany({ where: { superAdmin: true, status: "ACTIVE", userId: { not: superA.userId } }, select: { id: true } }));
    await runAsSystem(() => prisma.platformAdmin.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { status: "SUSPENDED" } }));
    try {
      // Nobody changes their own admin access (so not even the last super admin can step down)...
      const mine = overview.admins.find((x: any) => x.userId === superA.userId);
      const demoteSelf = await call(superCookie, "PATCH", `/platform/admins/${mine.id}`, { status: "SUSPENDED" });
      assert.equal(demoteSelf.status, 403);
      assert.match(demoteSelf.body.message, /your own admin access/);
      // ...and any change that would leave no active super admin is refused in the database transaction.
      await assert.rejects(runAsSystem(() => prisma.$transaction((tx) => assertSuperAdminRemains(tx, superA.userId))), /at least one active super admin/);
    } finally {
      await runAsSystem(() => prisma.platformAdmin.updateMany({ where: { id: { in: others.map((o) => o.id) } }, data: { status: "ACTIVE" } }));
    }
  });
});

describe("organisations", () => {
  test("create an organisation with an invited owner", async () => {
    const ownerEmail = `rls-test+${randomUUID()}@example.test`;
    const created = ok(await call(superCookie, "POST", "/platform/tenants", { name: "Gamma Clinic (test)", ownerName: "Gamma Owner", ownerEmail }), "create");
    trackOrganisation(created.id);
    assert.equal(created.inviteSent, false);
    assert.match(created.inviteUrl, /accept-invite\?token=/);
    const detail = ok(await call(superCookie, "GET", `/platform/tenants/${created.id}`), "detail");
    assert.equal(detail.members[0].email, ownerEmail);
    assert.equal(detail.members[0].status, "INVITED");
    assert.equal(detail.members[0].role, "OWNER");
    const audit = ok(await call(superCookie, "GET", `/platform/audit?tenantId=${created.id}`), "audit");
    assert.ok(audit.data.some((e: any) => e.action === "platform.organisation_created" && e.actor?.email === superA.email));
  });

  test("a suspended organisation is closed to its members until reactivated", async () => {
    ok(await call(superCookie, "PATCH", `/platform/tenants/${a.organisationId}`, { status: "SUSPENDED", reason: "Test suspension" }), "suspend");
    assert.equal((await call(a, "GET", `/organisations/${a.organisationId}/customers`)).status, 403);
    ok(await call(b, "GET", `/organisations/${b.organisationId}/customers`), "other organisation unaffected");
    ok(await call(superCookie, "PATCH", `/platform/tenants/${a.organisationId}`, { status: "ACTIVE", reason: "Reactivated by the test" }), "reactivate");
    ok(await call(a, "GET", `/organisations/${a.organisationId}/customers`), "open again");
  });

  test("feature switches per organisation and platform defaults", async () => {
    ok(await call(superCookie, "PATCH", `/platform/tenants/${a.organisationId}`, { features: { campaigns: false } }), "switch off");
    const off = await call(a, "GET", `/organisations/${a.organisationId}/campaigns`);
    assert.equal(off.status, 403);
    assert.match(off.body.message, /Campaigns is not available/);
    assert.equal(ok(await call(a, "GET", `/organisations/${a.organisationId}/access`), "access").features.campaigns, false);
    ok(await call(b, "GET", `/organisations/${b.organisationId}/campaigns`), "other organisation keeps it");
    ok(await call(superCookie, "PATCH", `/platform/tenants/${a.organisationId}`, { features: { campaigns: null } }), "back to default");
    ok(await call(a, "GET", `/organisations/${a.organisationId}/campaigns`), "on again");

    // Platform default off, organisation override on.
    ok(await call(superCookie, "PATCH", "/platform/settings", { featureDefaults: { automation: false } }), "default off");
    try {
      forgetFeatureDefaults();
      assert.equal((await call(b, "GET", `/organisations/${b.organisationId}/automations`)).status, 403);
      ok(await call(superCookie, "PATCH", `/platform/tenants/${a.organisationId}`, { features: { automation: true } }), "override on");
      ok(await call(a, "GET", `/organisations/${a.organisationId}/automations`), "override wins");
    } finally {
      ok(await call(superCookie, "PATCH", "/platform/settings", { featureDefaults: { automation: true } }), "default on");
      ok(await call(superCookie, "PATCH", `/platform/tenants/${a.organisationId}`, { features: { automation: null } }), "clear override");
      forgetFeatureDefaults();
    }
  });

  test("plan limits stop new customers and members beyond the plan", async () => {
    const plan = ok(await call(superCookie, "POST", "/platform/plans", { code: `test-${randomUUID().slice(0, 8)}`, name: "Tiny", priceMonthlyPaise: 99900, maxUsers: 1, maxCustomers: 1 }), "plan");
    trackPlan(plan.id);
    ok(await call(superCookie, "PATCH", `/platform/tenants/${b.organisationId}`, { planId: plan.id }), "assign plan");
    try {
      ok(await call(b, "POST", `/organisations/${b.organisationId}/customers`, { fullName: "First Customer", phone: "+919800000001" }), "first customer");
      const second = await call(b, "POST", `/organisations/${b.organisationId}/customers`, { fullName: "Second Customer", phone: "+919800000002" });
      assert.equal(second.status, 402);
      assert.match(second.body.message, /Tiny plan allows 1 customers/);
      const invite = await call(b, "POST", `/organisations/${b.organisationId}/team/members`, { fullName: "Extra Person", email: `rls-test+${randomUUID()}@example.test`, role: "SUPPORT_EXECUTIVE" });
      assert.equal(invite.status, 402);
      const dashboard = ok(await call(superCookie, "GET", "/platform/dashboard"), "dashboard");
      assert.ok(dashboard.revenue.monthlyListPricePaise >= 99900);
    } finally {
      ok(await call(superCookie, "PATCH", `/platform/tenants/${b.organisationId}`, { planId: null }), "remove plan");
    }
  });
});

describe("switching into an organisation", () => {
  test("time-limited admin access to one organisation, visible in its audit log", async () => {
    assert.equal((await call(superCookie, "POST", `/platform/tenants/${a.organisationId}/access`, { reason: "short" })).status, 400);
    const entered = await call(superCookie, "POST", `/platform/tenants/${a.organisationId}/access`, { reason: "Support ticket 1234: missing leads", minutes: 10 });
    const grant = ok(entered, "enter");
    const session = cookieFrom(entered, "zyva_session");
    const me = ok(await call(session, "GET", "/auth/me"), "me");
    assert.equal(me.organisations.length, 1);
    assert.equal(me.platformAccess.organisationId, a.organisationId);
    ok(await call(session, "GET", `/organisations/${a.organisationId}/customers`), "read");
    assert.equal(ok(await call(session, "GET", `/organisations/${a.organisationId}/access`), "access").roleName, "Platform admin");
    assert.equal((await call(session, "GET", `/organisations/${b.organisationId}/customers`)).status, 403);
    // Account routes are not available on this session.
    assert.equal((await call(session, "GET", "/auth/sessions")).status, 403);
    // The organisation sees the access in its own audit log.
    const log = ok(await call(a, "GET", `/organisations/${a.organisationId}/audit-logs?action=platform.`), "tenant audit");
    assert.ok(log.data.some((e: any) => e.action === "platform.access_started" && e.metadata.reason.includes("1234")));
    ok(await call(superCookie, "POST", `/platform/tenants/${a.organisationId}/access/${grant.grantId}/end`), "end");
    assert.equal((await call(session, "GET", `/organisations/${a.organisationId}/customers`)).status, 401);
  });
});

describe("users", () => {
  test("suspend, delete, restore and reactivate a workspace user", async () => {
    const member = await createMember(a, "SUPPORT_EXECUTIVE");
    ok(await call(member, "GET", `/organisations/${a.organisationId}/customers`), "works before");
    ok(await call(superCookie, "POST", `/platform/users/${member.userId}/suspend`), "suspend");
    assert.equal((await call(member, "GET", `/organisations/${a.organisationId}/customers`)).status, 401, "sessions ended");
    ok(await call(superCookie, "POST", `/platform/users/${member.userId}/delete`), "delete");
    const restored = ok(await call(superCookie, "POST", `/platform/users/${member.userId}/restore`), "restore");
    assert.equal(restored.deletedAt, null);
    assert.ok(restored.disabledAt, "a restored account stays suspended");
    const active = ok(await call(superCookie, "POST", `/platform/users/${member.userId}/reactivate`), "reactivate");
    assert.equal(active.disabledAt, null);
    const reset = ok(await call(superCookie, "POST", `/platform/users/${member.userId}/password-reset`), "reset");
    assert.match(reset.resetUrl, /reset-password\?token=/);
    assert.equal((await call(superCookie, "POST", `/platform/users/${member.userId}/explode`)).status, 400);
    assert.equal((await call(superCookie, "POST", `/platform/users/${superA.userId}/suspend`)).status, 403, "not your own account");
  });

  test("a non-super admin cannot act on a platform admin's account", async () => {
    const role = ok(await call(superCookie, "POST", "/platform/roles", { name: `Users ${randomUUID().slice(0, 6)}`, permissions: ["users.view", "users.manage"] }), "role");
    trackPlatformRole(role.id);
    const manager = await createPerson({ roleId: role.id });
    const cookie = await adminSignIn(manager);
    assert.equal((await call(cookie, "POST", `/platform/users/${superA.userId}/suspend`)).status, 403);
  });
});

describe("platform tables", () => {
  test("a tenant context can neither read nor write platform admins or the platform audit", async () => {
    const [admins, audit] = await runForTenant(a.organisationId, () => Promise.all([prisma.platformAdmin.count(), prisma.platformAuditLog.count()]));
    assert.equal(admins, 0);
    assert.equal(audit, 0);
    await assert.rejects(runForTenant(a.organisationId, () => prisma.platformAdmin.create({ data: { userId: a.userId, superAdmin: true } })));
  });

  test("a tenant context cannot see or add admin scopes and invitations, even its own organisation's", async () => {
    const [scopes, invitations] = await runForTenant(a.organisationId, () => Promise.all([
      prisma.platformAdminScope.count({ where: { organisationId: a.organisationId } }), prisma.platformAdminInvitation.count(),
    ]));
    assert.equal(scopes + invitations, 0);
    const superAdminRecord = await runAsSystem(() => prisma.platformAdmin.findUniqueOrThrow({ where: { userId: superA.userId } }));
    await assert.rejects(runForTenant(a.organisationId, () => prisma.platformAdminScope.create({ data: { adminId: superAdminRecord.id, organisationId: a.organisationId } })));
    await assert.rejects(runForTenant(a.organisationId, () => prisma.platformAdminInvitation.create({ data: { email: "x@zyva-admin.test", tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000), invitedById: a.userId } })));
  });

  test("the platform audit log and sign-in history cannot be changed", async () => {
    await assert.rejects(runAsSystem(() => prisma.platformAuditLog.updateMany({ where: { actorUserId: superA.userId }, data: { action: "tampered" } })), /append-only/);
    await assert.rejects(runAsSystem(() => prisma.loginEvent.deleteMany({ where: { userId: superA.userId } })), /append-only/);
  });

  test("closing sign-up refuses new workspaces", async () => {
    ok(await call(superCookie, "PATCH", "/platform/settings", { registrationOpen: false }), "close");
    try {
      const result = await call(null, "POST", "/auth/register", { fullName: "New Person", email: `rls-test+${randomUUID()}@example.test`, password: "A-long-password-123", organisationName: "Closed Clinic" });
      assert.equal(result.status, 403);
    } finally {
      ok(await call(superCookie, "PATCH", "/platform/settings", { registrationOpen: true }), "open");
    }
  });
});
