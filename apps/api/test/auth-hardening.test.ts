// Phase 1B-i: account lockout, MFA attempt limits and single use, password needed to turn MFA off,
// password change and signed-in sessions, invitation pre-hijacking, and encryption keys.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import * as argon2 from "argon2";
import { prisma, runAsSystem, runWithDbContext } from "@zyva/database";
import { createApp } from "../src/app.js";
import { AuthService, LOCK_AFTER_FAILURES } from "../src/modules/auth/auth.service.js";
import { decryptSecret, encryptSecret, encryptionConfigProblem, needsReencryption } from "../src/modules/core/crypto.js";
import { hashToken, newToken } from "../src/modules/core/tokens.js";
import { base32Decode, currentStep, hotp } from "../src/modules/core/totp.js";
import { cleanupTenants, createTenant, trackUser, type Tenant } from "./fixtures.js";

let app: INestApplication;
let baseUrl: string;
let auth: AuthService;
let owner: Tenant;

const PASSWORD = "correct horse battery";
const newEmail = () => `rls-test+${randomUUID()}@example.test`;
/** Service calls outside an HTTP request need a database context, as a request would have. */
const svc = <T>(fn: () => Promise<T>) => runWithDbContext({}, fn);
const failsWith = async (work: Promise<unknown>, status: number, message?: RegExp) => {
  await assert.rejects(work, (e: { getStatus?: () => number; message: string }) => {
    assert.equal(e.getStatus?.(), status, e.message);
    if (message) assert.match(e.message, message);
    return true;
  });
};

async function createUser(overrides: { emailVerifiedAt?: Date | null; email?: string } = {}) {
  const email = overrides.email ?? newEmail();
  const passwordHash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
  const user = await runAsSystem(() => prisma.user.create({ data: {
    email, emailNormalized: email, fullName: "Auth Test", passwordHash,
    emailVerifiedAt: overrides.emailVerifiedAt === undefined ? new Date() : overrides.emailVerifiedAt,
  } }));
  trackUser(user.id);
  return user;
}
/** A session for the user, as a cookie, with its row id. */
async function signIn(userId: string) {
  const { token, tokenHash } = newToken();
  const session = await prisma.session.create({ data: { userId, tokenHash, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } });
  return { cookie: `zyva_session=${token}`, id: session.id };
}
const userRow = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
const totpNow = (secret: string) => hotp(base32Decode(secret), currentStep()).toString().padStart(6, "0");

type Result = { status: number; body: any; text: string };
async function call(cookie: string | null, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}

/** Turns MFA on for a user through the service and returns the secret and recovery codes. */
async function withMfa(userId: string) {
  const session = await signIn(userId);
  const { secret } = await svc(() => auth.setupMfa(userId));
  const { recoveryCodes } = await svc(() => auth.enableMfa(userId, session.id, { code: totpNow(secret) }));
  return { secret, recoveryCodes, session };
}

before(async () => {
  owner = await createTenant("Auth");
  process.env.NODE_ENV = "development";
  delete process.env.EMAIL_FROM;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  auth = app.get(AuthService);
});

after(async () => {
  await app?.close();
  const created = await runAsSystem(() => prisma.user.findMany({ where: { email: { startsWith: "rls-test+" } }, select: { id: true } }));
  created.forEach((u) => trackUser(u.id));
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("account lockout", () => {
  test("five wrong passwords lock the account, even against the right password; the lock doubles and expires", async () => {
    const user = await createUser();
    for (let i = 0; i < LOCK_AFTER_FAILURES; i++) await failsWith(svc(() => auth.login({ email: user.email, password: "wrong password" })), 401);
    const locked = await userRow(user.id);
    assert.equal(locked.failedAuthCount, LOCK_AFTER_FAILURES);
    assert.ok(locked.authLockedUntil && locked.authLockedUntil > new Date(), "locked");
    await failsWith(svc(() => auth.login({ email: user.email, password: PASSWORD })), 429, /Try again in 1 minute/);

    // Once the lock has passed, the next wrong password locks for twice as long.
    await prisma.user.update({ where: { id: user.id }, data: { authLockedUntil: new Date(Date.now() - 1000) } });
    await failsWith(svc(() => auth.login({ email: user.email, password: "wrong again" })), 401);
    const minutes = ((await userRow(user.id)).authLockedUntil!.getTime() - Date.now()) / 60_000;
    assert.ok(minutes > 1.5 && minutes <= 2, `second lock is 2 minutes, got ${minutes.toFixed(2)}`);

    // After the lock, the right password signs in and clears the count.
    await prisma.user.update({ where: { id: user.id }, data: { authLockedUntil: new Date(Date.now() - 1000) } });
    const result = await svc(() => auth.login({ email: user.email, password: PASSWORD }, { userAgent: "Test agent" }));
    assert.ok("token" in result);
    const cleared = await userRow(user.id);
    assert.deepEqual([cleared.failedAuthCount, cleared.authLockedUntil], [0, null]);
    const session = await prisma.session.findUniqueOrThrow({ where: { tokenHash: hashToken(result.token) } });
    assert.equal(session.userAgent, "Test agent");
    assert.ok(session.lastSeenAt);
  });

  test("a password reset lifts the lock", async () => {
    const user = await createUser();
    await prisma.user.update({ where: { id: user.id }, data: { failedAuthCount: 9, authLockedUntil: new Date(Date.now() + 30 * 60_000) } });
    const { token, tokenHash } = newToken();
    await prisma.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 60_000) } });
    await svc(() => auth.resetPassword({ token, password: "a brand new password" }));
    assert.ok("token" in await svc(() => auth.login({ email: user.email, password: "a brand new password" })));
  });
});

describe("two-step sign-in", () => {
  test("a sign-in attempt allows five codes in total, even when they arrive at once", async () => {
    const user = await createUser();
    await withMfa(user.id);
    const start = await svc(() => auth.login({ email: user.email, password: PASSWORD }));
    assert.ok("mfaRequired" in start);
    const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => svc(() => auth.verifyMfaLogin({ mfaToken: start.mfaToken, code: "000000" }))));
    assert.ok(attempts.every((a) => a.status === "rejected"));
    const challenge = await prisma.mfaChallenge.findUniqueOrThrow({ where: { tokenHash: hashToken(start.mfaToken) } });
    assert.equal(challenge.attempts, 5, "no more than five attempts were counted");
  });

  test("one challenge gives one session, even with two valid codes sent together", async () => {
    const user = await createUser();
    const { recoveryCodes } = await withMfa(user.id);
    const start = await svc(() => auth.login({ email: user.email, password: PASSWORD }));
    assert.ok("mfaRequired" in start);
    const before = await prisma.session.count({ where: { userId: user.id } });
    const results = await Promise.allSettled(recoveryCodes.slice(0, 2).map((code) => svc(() => auth.verifyMfaLogin({ mfaToken: start.mfaToken, code }))));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(await prisma.session.count({ where: { userId: user.id } }), before + 1);
  });

  test("wrong codes count towards the account lockout", async () => {
    const user = await createUser();
    await withMfa(user.id);
    for (let i = 0; i < LOCK_AFTER_FAILURES; i++) {
      const start = await svc(() => auth.login({ email: user.email, password: PASSWORD }));
      assert.ok("mfaRequired" in start);
      await failsWith(svc(() => auth.verifyMfaLogin({ mfaToken: start.mfaToken, code: "000000" })), 401);
    }
    await failsWith(svc(() => auth.login({ email: user.email, password: PASSWORD })), 429);
  });

  test("turning MFA on ends the user's other sessions", async () => {
    const user = await createUser();
    const other = await signIn(user.id);
    const { session } = await withMfa(user.id);
    assert.equal(await prisma.session.count({ where: { id: other.id } }), 0);
    assert.equal(await prisma.session.count({ where: { id: session.id } }), 1);
  });

  test("a setup restarted elsewhere cannot be switched on with the old code", async () => {
    const user = await createUser();
    const session = await signIn(user.id);
    const first = await svc(() => auth.setupMfa(user.id));
    const code = totpNow(first.secret);
    await svc(() => auth.setupMfa(user.id)); // another tab
    await failsWith(svc(() => auth.enableMfa(user.id, session.id, { code })), 400);
    assert.equal((await userRow(user.id)).mfaEnabledAt, null);
  });

  test("turning MFA off needs the password as well as a code", async () => {
    const user = await createUser();
    const { recoveryCodes, session } = await withMfa(user.id);
    const off = (body: unknown) => call(session.cookie, "POST", "/auth/mfa/disable", body);
    assert.equal((await off({ code: recoveryCodes[0] })).status, 400, "password missing");
    assert.equal((await off({ code: recoveryCodes[0], password: "not my password" })).status, 400, "wrong password");
    assert.equal((await off({ code: "zzzz-zzzz", password: PASSWORD })).status, 400, "wrong code");
    assert.ok((await userRow(user.id)).mfaEnabledAt, "still on");
    assert.equal((await userRow(user.id)).failedAuthCount, 2, "the wrong password and the wrong code were counted");
    const done = await off({ code: recoveryCodes[0], password: PASSWORD });
    assert.equal(done.status, 200, done.text);
    assert.equal((await userRow(user.id)).mfaEnabledAt, null);
  });
});

describe("password and sessions", () => {
  test("changing the password needs the current one and signs out every other session", async () => {
    const user = await createUser();
    const [mine, other] = [await signIn(user.id), await signIn(user.id)];
    assert.equal((await call(mine.cookie, "POST", "/auth/change-password", { currentPassword: "nope", newPassword: "another long password" })).status, 400);
    assert.equal((await call(mine.cookie, "POST", "/auth/change-password", { currentPassword: PASSWORD, newPassword: "short" })).status, 400);
    const changed = await call(mine.cookie, "POST", "/auth/change-password", { currentPassword: PASSWORD, newPassword: "another long password" });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.body.otherSessionsEnded, 1);
    assert.equal((await call(other.cookie, "GET", "/auth/me")).status, 401);
    assert.equal((await call(mine.cookie, "GET", "/auth/me")).status, 200);
    assert.ok("token" in await svc(() => auth.login({ email: user.email, password: "another long password" })));
  });

  test("a user lists their sessions and signs out others, never someone else's", async () => {
    const user = await createUser();
    const [mine, phone, laptop] = [await signIn(user.id), await signIn(user.id), await signIn(user.id)];
    const stranger = await signIn((await createUser()).id);
    const list = await call(mine.cookie, "GET", "/auth/sessions");
    assert.equal(list.status, 200, list.text);
    assert.equal(list.body.length, 3);
    assert.deepEqual(list.body.filter((s: { current: boolean }) => s.current).map((s: { id: string }) => s.id), [mine.id]);

    assert.equal((await call(mine.cookie, "DELETE", `/auth/sessions/${stranger.id}`)).status, 404, "another user's session");
    assert.equal((await call(mine.cookie, "DELETE", `/auth/sessions/not-a-uuid`)).status, 404);
    assert.equal((await call(mine.cookie, "DELETE", `/auth/sessions/${mine.id}`)).status, 400, "use sign out for this one");
    assert.equal((await call(mine.cookie, "DELETE", `/auth/sessions/${phone.id}`)).status, 200);
    assert.equal((await call(phone.cookie, "GET", "/auth/me")).status, 401);

    const others = await call(mine.cookie, "POST", "/auth/sessions/revoke-others");
    assert.equal(others.body.revoked, 1);
    assert.equal((await call(laptop.cookie, "GET", "/auth/me")).status, 401);
    assert.equal((await call(stranger.cookie, "GET", "/auth/me")).status, 200, "other users are untouched");
  });
});

describe("invitations cannot be used to take over a pre-registered account", () => {
  test("an unverified account registered by someone else gets the invitee's own password", async () => {
    // Someone registers the invitee's address first and never verifies it (they cannot read that inbox).
    const email = newEmail();
    const squatter = await createUser({ email, emailVerifiedAt: null });
    const squatterSession = await signIn(squatter.id);
    await prisma.user.update({ where: { id: squatter.id }, data: { mfaEnabledAt: new Date(), mfaSecretEnc: encryptSecret("mfa-secret", "JBSWY3DPEHPK3PXP") } });

    const invite = await call(owner.cookie, "POST", `/organisations/${owner.organisationId}/team/members`, { fullName: "Real Person", email, role: "ANALYST" });
    assert.equal(invite.status, 201, invite.text);
    const token = new URL(invite.body.inviteUrl).searchParams.get("token")!;
    const lookup = await call(null, "POST", "/invitations/lookup", { token });
    assert.equal(lookup.body.needsAccount, true, "the invitee is asked to choose a password");
    assert.equal((await call(null, "POST", "/invitations/accept", { token })).status, 400, "a password is required");
    const accepted = await call(null, "POST", "/invitations/accept", { token, fullName: "Real Person", password: "the invitee's password" });
    assert.equal(accepted.status, 200, accepted.text);

    await failsWith(svc(() => auth.login({ email, password: PASSWORD })), 401);
    assert.equal((await call(squatterSession.cookie, "GET", "/auth/me")).status, 401, "the squatter's session ended");
    const claimed = await userRow(squatter.id);
    assert.ok(claimed.emailVerifiedAt);
    assert.deepEqual([claimed.mfaEnabledAt, claimed.mfaSecretEnc], [null, null], "the squatter's MFA was removed");
    const login = await svc(() => auth.login({ email, password: "the invitee's password" }));
    assert.ok("token" in login && login.organisations.some((o) => o.organisation.id === owner.organisationId));
  });
});

describe("encryption keys", () => {
  const saved = { ...process.env };
  const restore = () => { for (const k of ["ENCRYPTION_KEY", "ENCRYPTION_KEY_ID", "ENCRYPTION_KEYS_PREVIOUS", "NODE_ENV"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
  const key1 = Buffer.alloc(32, 1).toString("base64");
  const key2 = Buffer.alloc(32, 2).toString("hex");

  test("values are bound to their purpose and carry their key id", () => {
    try {
      process.env.ENCRYPTION_KEY = key1; process.env.ENCRYPTION_KEY_ID = "k1";
      const sealed = encryptSecret("webhook-secret", "whsec_123");
      assert.match(sealed, /^v2\.k1\./);
      assert.equal(decryptSecret("webhook-secret", sealed), "whsec_123");
      assert.throws(() => decryptSecret("mfa-secret", sealed), "a value cannot be moved to another field");
      assert.notEqual(encryptSecret("webhook-secret", "whsec_123"), sealed, "random IV");
    } finally { restore(); }
  });

  test("rotation: old values stay readable with the previous key listed, and are flagged for re-encryption", () => {
    try {
      process.env.ENCRYPTION_KEY = key1; process.env.ENCRYPTION_KEY_ID = "k1";
      const old = encryptSecret("channel-credentials", "{\"token\":\"abc\"}");
      process.env.ENCRYPTION_KEY = key2; process.env.ENCRYPTION_KEY_ID = "k2";
      assert.throws(() => decryptSecret("channel-credentials", old), /"k1" is not configured/);
      process.env.ENCRYPTION_KEYS_PREVIOUS = `k1:${key1}`;
      assert.equal(decryptSecret("channel-credentials", old), "{\"token\":\"abc\"}");
      assert.equal(needsReencryption(old), true);
      assert.equal(needsReencryption(encryptSecret("channel-credentials", "x")), false);
    } finally { restore(); }
  });

  test("values written before key ids existed are still readable and flagged", async () => {
    const { createCipheriv, createHash, randomBytes } = await import("node:crypto");
    const key = createHash("sha256").update(`zyva-mfa:${process.env.SESSION_SECRET}`).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([cipher.update("LEGACYSECRET", "utf8"), cipher.final()]);
    const legacy = [iv, cipher.getAuthTag(), data].map((p) => p.toString("base64url")).join(".");
    assert.equal(decryptSecret("mfa-secret", legacy), "LEGACYSECRET");
    assert.equal(needsReencryption(legacy), true);
  });

  test("production refuses to start without a proper ENCRYPTION_KEY", () => {
    try {
      process.env.NODE_ENV = "production"; delete process.env.ENCRYPTION_KEY;
      assert.match(encryptionConfigProblem() ?? "", /ENCRYPTION_KEY is required/);
      process.env.ENCRYPTION_KEY = "too-short";
      assert.match(encryptionConfigProblem() ?? "", /32 random bytes/);
      process.env.ENCRYPTION_KEY = key1;
      assert.equal(encryptionConfigProblem(), null);
    } finally { restore(); }
  });
});
