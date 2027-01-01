import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword } from "../core/password.js";
import { runAsSystem, runWithDbContext, setDbContext } from "@zyva/database";
import { isPlatformAdminCandidate, sessionHours } from "../platform/platform-access.js";
import { recordLoginEvent, recordPlatformAudit } from "../platform/platform-audit.js";
import { z } from "zod";
import QRCode from "qrcode";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { hashToken, newToken } from "../core/tokens.js";
import { decryptSecret, encryptSecret } from "../core/crypto.js";
import { newRecoveryCodes, newTotpSecret, otpauthUrl, verifyTotp } from "../core/totp.js";
import { parse } from "../core/validation.js";
import { BUILT_IN_ROLES, PERMISSIONS, PERMISSION_KEYS, permissionsFor, type BuiltInRole } from "../core/permissions.js";

const ProfileInput = z.object({ fullName: z.string().trim().min(2).max(180) }).strict();
/** The Administration permissions: all of them is full admin access, some is partial. */
const ADMIN_PERMISSIONS = PERMISSION_KEYS.filter((p) => PERMISSIONS[p].group === "Administration");
import { enqueue, sealToken } from "../jobs/jobs.js";
import { EmailService } from "./email.service.js";

const Register = z.object({
  fullName: z.string().trim().min(1).max(180),
  email: z.email().transform((value) => value.trim().toLowerCase()),
  password: z.string().min(12).max(128),
  /**
   * Ignored: accepted so older clients keep working. Organisations are created through onboarding
   * (a business template is required), never at sign-up.
   */
  organisationName: z.string().trim().max(180).optional(),
});
const Login = z.object({ email: z.email(), password: z.string().min(1).max(128) });

// Verified against when the email is unknown, so failed logins take the same
// time whether or not an account exists (prevents account enumeration by timing).
let dummyPasswordHash: Promise<string> | undefined;
const getDummyPasswordHash = () => (dummyPasswordHash ??= hashPassword(newToken().token));

/** Failed attempts allowed before an account is locked; each further failure doubles the lock, up to 30 minutes. */
export const LOCK_AFTER_FAILURES = 5;
const MAX_LOCK_MINUTES = 30;
const SESSION_DAYS = 14;

export type SessionInfo = { userAgent?: string | undefined; ip?: string | undefined };
/** PlatformSetting key: false closes self-service sign-up (organisations are then created by platform admins). */
export const REGISTRATION_OPEN_KEY = "registration.open";
/** Platform sign-in challenges also cover setting up two-step verification, so they last longer. */
const PLATFORM_CHALLENGE_MINUTES = 10;

class AccountLockedException extends HttpException {
  constructor(until: Date) {
    const minutes = Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60_000));
    super(`Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or reset your password.`, HttpStatus.TOO_MANY_REQUESTS);
  }
}

@Injectable()
export class AuthService {
  constructor(private readonly db: DatabaseService, private readonly email: EmailService, private readonly audit: AuditService) {}

  async register(input: unknown) {
    const data = parse(Register, input);
    // Platform admins can close self-service sign-up; organisations are then created from the admin console.
    const registration = await this.db.client.platformSetting.findUnique({ where: { key: REGISTRATION_OPEN_KEY } });
    if (registration?.value === false) throw new ForbiddenException("New sign-ups are closed. Contact Zyva Connect to get a workspace.");
    const developmentBypass = process.env.NODE_ENV === "development" && !this.email.isConfigured();
    const exists = await this.db.client.user.findUnique({ where: { emailNormalized: data.email } });
    if (exists) throw new ConflictException("An account with this email already exists");
    if (!developmentBypass) this.email.assertConfigured();
    const passwordHash = await hashPassword(data.password);
    const { token: rawToken, tokenHash } = newToken();
    // System context: the account is created before anyone is signed in. The organisation comes
    // later, from onboarding (OnboardingService.complete), once a business template is chosen.
    const user = await runAsSystem(() => this.db.client.$transaction(async (tx) => {
      const createdUser = await tx.user.create({ data: {
        email: data.email, emailNormalized: data.email, fullName: data.fullName, passwordHash,
        ...(developmentBypass ? { emailVerifiedAt: new Date() } : {}),
      } });
      if (!developmentBypass) {
        await tx.verificationToken.create({ data: { userId: createdUser.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24) } });
        await enqueue(tx, [{ type: "email.account", organisationId: null, payload: { kind: "verify", userId: createdUser.id, tokenEnc: sealToken(rawToken) } }]);
      }
      return createdUser;
    }));
    return { userId: user.id, verificationRequired: !developmentBypass, ...(developmentBypass ? { developmentEmailBypass: true } : { verificationSent: true }) };
  }

  /**
   * First sign-in step. `platform`: the admin console sign-in, which always needs a second factor:
   * it returns a challenge for the code, or (when two-step verification is not on yet) a challenge
   * to set it up first. It never opens a workspace session, and a workspace challenge never opens
   * an admin session.
   */
  async login(input: unknown, info: SessionInfo = {}, platform = false) {
    const data = parse(Login, input);
    const email = data.email.trim().toLowerCase();
    const failed = (reason: string, userId?: string) => recordLoginEvent({ userId: userId ?? null, email, success: false, reason, platform, ip: info.ip, userAgent: info.userAgent });
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: email } });
    // A locked account is refused even with the right password, so guessing cannot continue.
    if (user?.authLockedUntil && user.authLockedUntil > new Date()) {
      await failed("locked", user.id);
      throw new AccountLockedException(user.authLockedUntil);
    }
    const passwordValid = await verifyPassword(user?.passwordHash ?? await getDummyPasswordHash(), data.password);
    const blocked = Boolean(user?.disabledAt || user?.deletedAt);
    if (user && !blocked && !passwordValid) await this.recordFailure(user.id);
    if (!user || blocked || !passwordValid) {
      await failed(!user ? "unknown_account" : blocked ? "account_disabled" : "bad_password", user?.id);
      throw new UnauthorizedException("Invalid email or password");
    }
    if (!user.emailVerifiedAt) {
      if (process.env.NODE_ENV === "development" && !this.email.isConfigured()) {
        await this.db.client.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
      } else {
        await failed("email_not_verified", user.id);
        throw new UnauthorizedException("Verify your email before signing in");
      }
    }
    if (platform) {
      if (!await isPlatformAdminCandidate(user.id)) {
        await failed("not_platform_admin", user.id);
        throw new ForbiddenException("This account does not have access to the admin console");
      }
      const { token: mfaToken, tokenHash } = newToken();
      await this.db.client.mfaChallenge.create({ data: { userId: user.id, tokenHash, platform: true, expiresAt: new Date(Date.now() + PLATFORM_CHALLENGE_MINUTES * 60 * 1000) } });
      return user.mfaEnabledAt ? { mfaRequired: true as const, mfaToken } : { mfaSetupRequired: true as const, mfaToken };
    }
    if (user.mfaEnabledAt) {
      // Password is correct but a second factor is required: issue a 5-minute challenge, not a session.
      // The failure count is reset only once the second factor is also right.
      const { token: mfaToken, tokenHash } = newToken();
      await this.db.client.mfaChallenge.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 5 * 60 * 1000) } });
      return { mfaRequired: true as const, mfaToken };
    }
    return this.startSession(user, "password", info);
  }

  /** Counts a failed password or code; locks the account for 1, 2, 4 … 30 minutes from the fifth failure on. */
  private async recordFailure(userId: string) {
    const { failedAuthCount } = await this.db.client.user.update({ where: { id: userId }, data: { failedAuthCount: { increment: 1 } }, select: { failedAuthCount: true } });
    if (failedAuthCount < LOCK_AFTER_FAILURES) return;
    const minutes = Math.min(MAX_LOCK_MINUTES, 2 ** (failedAuthCount - LOCK_AFTER_FAILURES));
    await this.db.client.user.update({ where: { id: userId }, data: { authLockedUntil: new Date(Date.now() + minutes * 60_000) } });
    if (failedAuthCount === LOCK_AFTER_FAILURES) await this.audit.recordForUser(userId, { action: "auth.locked", objectType: "User", metadata: { minutes } });
  }

  private async assertNotLocked(userId: string) {
    const { authLockedUntil } = await this.db.client.user.findUniqueOrThrow({ where: { id: userId }, select: { authLockedUntil: true } });
    if (authLockedUntil && authLockedUntil > new Date()) throw new AccountLockedException(authLockedUntil);
  }

  /** Checks the signed-in user's password (for sensitive changes), counting a wrong one towards the lockout. */
  private async checkPassword(user: { id: string; passwordHash: string }, password: string) {
    await this.assertNotLocked(user.id);
    if (await verifyPassword(user.passwordHash, password)) return;
    await this.recordFailure(user.id);
    throw new BadRequestException("Your current password is incorrect");
  }

  /** Second login step: a 6-digit authenticator code or a one-time recovery code. */
  async verifyMfaLogin(input: unknown, info: SessionInfo = {}, platform = false) {
    const data = parse(z.object({ mfaToken: z.string().min(32).max(256), code: z.string().trim().min(6).max(20) }), input);
    const challenge = await this.claimChallenge(data.mfaToken, platform);
    if (challenge.user.authLockedUntil && challenge.user.authLockedUntil > new Date()) throw new AccountLockedException(challenge.user.authLockedUntil);
    const method = await this.checkSecondFactor(challenge.user, data.code);
    if (!method) {
      await this.recordFailure(challenge.userId);
      await recordLoginEvent({ userId: challenge.userId, email: challenge.user.emailNormalized, success: false, reason: "bad_second_factor", platform, ip: info.ip, userAgent: info.userAgent });
      throw new UnauthorizedException(challenge.attempts >= 5 ? "Too many incorrect codes. Sign in again." : "Incorrect code");
    }
    await this.consumeChallenge(challenge.id);
    return this.startSession(challenge.user, method, info, platform);
  }

  /**
   * Claims one attempt on an unexpired, unused sign-in challenge of the right kind. Each attempt is
   * a single conditional update, so parallel requests cannot exceed the 5 attempts.
   */
  private async claimChallenge(mfaToken: string, platform: boolean) {
    const expired = () => new UnauthorizedException("This sign-in attempt has expired. Sign in again.");
    const tokenHash = hashToken(mfaToken);
    const claimed = await this.db.client.mfaChallenge.updateMany({
      where: { tokenHash, platform, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: 5 } },
      data: { attempts: { increment: 1 } },
    });
    if (!claimed.count) throw expired();
    const challenge = await this.db.client.mfaChallenge.findUniqueOrThrow({ where: { tokenHash }, include: { user: true } });
    if (challenge.user.disabledAt || challenge.user.deletedAt) throw expired();
    // Admin access may have been taken away since the password step.
    if (platform && !await isPlatformAdminCandidate(challenge.userId)) throw expired();
    return challenge;
  }

  /** Single use: only one request can consume the challenge and get a session. */
  private async consumeChallenge(id: string) {
    const consumed = await this.db.client.mfaChallenge.updateMany({ where: { id, consumedAt: null }, data: { consumedAt: new Date() } });
    if (!consumed.count) throw new UnauthorizedException("This sign-in attempt has expired. Sign in again.");
  }

  /**
   * Admin console sign-in for an admin without two-step verification: after the password step,
   * the challenge token lets them set it up (QR code), and confirming a code opens the session.
   */
  async platformMfaSetup(input: unknown) {
    const { mfaToken } = parse(z.object({ mfaToken: z.string().min(32).max(256) }), input);
    const challenge = await this.claimChallenge(mfaToken, true);
    if (challenge.user.mfaEnabledAt) throw new BadRequestException("Two-step verification is already on. Sign in again and enter your code.");
    return this.setupMfa(challenge.userId);
  }

  async platformMfaEnable(input: unknown, info: SessionInfo = {}) {
    const data = parse(z.object({ mfaToken: z.string().min(32).max(256), code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") }), input);
    const challenge = await this.claimChallenge(data.mfaToken, true);
    // No session exists yet, so every session of the account ends (a random id matches none).
    const { recoveryCodes } = await this.enableMfa(challenge.userId, randomUUID(), { code: data.code });
    await this.consumeChallenge(challenge.id);
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: challenge.userId } });
    return { ...await this.startSession(user, "totp_setup", info, true), recoveryCodes };
  }

  /** Accepts a TOTP code (marking its time step used) or an unused recovery code (marking it used). */
  private async checkSecondFactor(user: { id: string; mfaSecretEnc: string | null; mfaLastStep: number | null }, code: string): Promise<"totp" | "recovery_code" | null> {
    if (!user.mfaSecretEnc) return null;
    if (/^\d{6}$/.test(code)) {
      const step = verifyTotp(decryptSecret("mfa-secret", user.mfaSecretEnc), code, user.mfaLastStep);
      if (step === null) return null;
      // Conditional update guards against two concurrent requests both accepting the same code.
      const claimed = await this.db.client.user.updateMany({ where: { id: user.id, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] }, data: { mfaLastStep: step } });
      return claimed.count ? "totp" : null;
    }
    const used = await this.db.client.mfaRecoveryCode.updateMany({ where: { userId: user.id, codeHash: hashToken(code.toLowerCase()), usedAt: null }, data: { usedAt: new Date() } });
    return used.count ? "recovery_code" : null;
  }

  private async startSession(user: { id: string; fullName: string; email: string }, method: string, info: SessionInfo, platform = false) {
    // The user is now authenticated: let row-level security show their own memberships.
    setDbContext({ userId: user.id });
    const { token, tokenHash } = newToken();
    const now = new Date();
    const lifetimeMs = platform ? sessionHours() * 60 * 60 * 1000 : SESSION_DAYS * 24 * 60 * 60 * 1000;
    await this.db.client.$transaction([
      this.db.client.session.deleteMany({ where: { userId: user.id, expiresAt: { lte: now } } }),
      this.db.client.session.create({ data: {
        userId: user.id, tokenHash, platform, expiresAt: new Date(now.getTime() + lifetimeMs), lastSeenAt: now,
        userAgent: info.userAgent?.slice(0, 300) || null, ipAddress: info.ip?.slice(0, 64) || null,
      } }),
      this.db.client.user.update({ where: { id: user.id }, data: { failedAuthCount: 0, authLockedUntil: null } }),
    ]);
    await recordLoginEvent({ userId: user.id, email: user.email, success: true, reason: method, platform, ip: info.ip, userAgent: info.userAgent });
    if (platform) {
      await recordPlatformAudit({ userId: user.id, ip: info.ip, userAgent: info.userAgent }, { action: "platform.signed_in", targetType: "User", targetId: user.id, metadata: { method } });
      return { token, user: { id: user.id, fullName: user.fullName, email: user.email }, organisations: [] };
    }
    const organisations = await this.db.client.membership.findMany({
      where: { userId: user.id, status: "ACTIVE", organisation: { status: "ACTIVE" } },
      select: { role: true, organisation: { select: { id: true, name: true } } },
    });
    await this.audit.recordForUser(user.id, { action: "auth.login", objectType: "User", metadata: { method } });
    return { token, user: { id: user.id, fullName: user.fullName, email: user.email }, organisations, onboarding: await this.onboardingInProgress(user.id) };
  }

  /** Step 1 of turning MFA on: store a new (inactive) secret and return it for the authenticator app. */
  async setupMfa(userId: string) {
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mfaEnabledAt) throw new BadRequestException("Two-step verification is already on");
    const secret = newTotpSecret();
    const stored = await this.db.client.user.updateMany({ where: { id: userId, mfaEnabledAt: null }, data: { mfaSecretEnc: encryptSecret("mfa-secret", secret), mfaLastStep: null } });
    if (!stored.count) throw new BadRequestException("Two-step verification is already on");
    const url = otpauthUrl(secret, user.email);
    return { secret, otpauthUrl: url, qrDataUrl: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
  }

  /** Step 2: confirm a code from the app, switch MFA on, and return recovery codes (shown once). */
  async enableMfa(userId: string, sessionId: string, input: unknown) {
    const { code } = parse(z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") }), input);
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mfaEnabledAt) throw new BadRequestException("Two-step verification is already on");
    if (!user.mfaSecretEnc) throw new BadRequestException("Start setup first");
    if (await this.checkSecondFactor(user, code) !== "totp") throw new BadRequestException("That code did not match. Check the time on your phone and try again.");
    const recoveryCodes = newRecoveryCodes();
    await this.db.client.$transaction(async (tx) => {
      // Only the secret the code was checked against is switched on: a setup started meanwhile in another tab fails this.
      const switched = await tx.user.updateMany({ where: { id: userId, mfaEnabledAt: null, mfaSecretEnc: user.mfaSecretEnc }, data: { mfaEnabledAt: new Date() } });
      if (!switched.count) throw new ConflictException("Setup was restarted elsewhere. Scan the new QR code and try again.");
      await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
      await tx.mfaRecoveryCode.createMany({ data: recoveryCodes.map((rc) => ({ userId, codeHash: hashToken(rc) })) });
      // Sessions signed in with only a password end; this one stays.
      await tx.session.deleteMany({ where: { userId, id: { not: sessionId } } });
    });
    await this.audit.recordForUser(userId, { action: "auth.mfa_enabled", objectType: "User" });
    return { enabled: true, recoveryCodes };
  }

  /** Turning MFA off needs both the password and a code, so a stolen session alone cannot do it. */
  async disableMfa(userId: string, sessionId: string, input: unknown) {
    const { code, password } = parse(z.object({ code: z.string().trim().min(6).max(20), password: z.string().min(1).max(128) }), input);
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.mfaEnabledAt) throw new BadRequestException("Two-step verification is not on");
    await this.checkPassword(user, password);
    if (!await this.checkSecondFactor(user, code)) {
      await this.recordFailure(userId);
      throw new BadRequestException("Incorrect code");
    }
    await this.db.client.$transaction([
      this.db.client.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.db.client.user.update({ where: { id: userId }, data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaLastStep: null } }),
      // Sessions elsewhere end, so a change of security settings is always followed by a fresh sign-in there.
      this.db.client.session.deleteMany({ where: { userId, id: { not: sessionId } } }),
    ]);
    await this.audit.recordForUser(userId, { action: "auth.mfa_disabled", objectType: "User" });
    return { enabled: false };
  }

  /** Changes the password of a signed-in user. Every other session ends; this one stays. */
  async changePassword(userId: string, sessionId: string, input: unknown) {
    const data = parse(z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(12, "Use at least 12 characters").max(128) }), input);
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: userId } });
    await this.checkPassword(user, data.currentPassword);
    if (data.currentPassword === data.newPassword) throw new BadRequestException("Choose a password different from the current one");
    const passwordHash = await hashPassword(data.newPassword);
    const { count: signedOut } = await this.db.client.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash, failedAuthCount: 0, authLockedUntil: null } });
      await tx.passwordResetToken.deleteMany({ where: { userId, consumedAt: null } });
      return tx.session.deleteMany({ where: { userId, id: { not: sessionId } } });
    });
    await this.audit.recordForUser(userId, { action: "auth.password_changed", objectType: "User", metadata: { otherSessionsEnded: signedOut } });
    return { changed: true, otherSessionsEnded: signedOut };
  }

  async listSessions(userId: string, sessionId: string) {
    const sessions = await this.db.client.session.findMany({
      where: { userId, expiresAt: { gt: new Date() } }, orderBy: [{ lastSeenAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      select: { id: true, createdAt: true, lastSeenAt: true, expiresAt: true, userAgent: true },
    });
    return sessions.map((s) => ({ ...s, current: s.id === sessionId }));
  }

  async revokeSession(userId: string, sessionId: string, targetId: string) {
    if (!z.uuid().safeParse(targetId).success) throw new NotFoundException("Session not found");
    if (targetId === sessionId) throw new BadRequestException("To end this session, sign out");
    const { count } = await this.db.client.session.deleteMany({ where: { id: targetId, userId } });
    if (!count) throw new NotFoundException("Session not found");
    await this.audit.recordForUser(userId, { action: "auth.session_revoked", objectType: "User" });
    return { revoked: true };
  }

  async revokeOtherSessions(userId: string, sessionId: string) {
    const { count } = await this.db.client.session.deleteMany({ where: { userId, id: { not: sessionId } } });
    if (count) await this.audit.recordForUser(userId, { action: "auth.sessions_revoked", objectType: "User", metadata: { count } });
    return { revoked: count };
  }

  async logout(token?: string) {
    if (token) {
      const tokenHash = hashToken(token);
      await this.db.client.session.deleteMany({ where: { tokenHash } });
    }
  }

  /**
   * The signed-in user and the organisations they can open. A session opened by a platform admin
   * switching into an organisation (accessGrant) can open that organisation only.
   */
  async current(userId: string, accessGrant?: { id: string; organisationId: string; expiresAt: Date; reason: string } | null) {
    const found = await this.db.client.user.findUnique({ where: { id: userId }, select: { id: true, fullName: true, email: true, mfaEnabledAt: true, _count: { select: { mfaRecoveryCodes: { where: { usedAt: null } } } } } });
    if (!found) throw new UnauthorizedException();
    const { mfaEnabledAt, _count, ...user } = found;
    const me = { ...user, mfaEnabled: Boolean(mfaEnabledAt), recoveryCodesLeft: mfaEnabledAt ? _count.mfaRecoveryCodes : 0 };
    if (accessGrant) {
      // System context: the admin is not a member, so the organisation is not visible to them otherwise.
      const organisation = await runAsSystem(() => this.db.client.organisation.findUniqueOrThrow({ where: { id: accessGrant.organisationId }, select: { id: true, name: true } }));
      return { user: me, organisations: [{ role: "ADMIN", organisation }], platformAccess: { grantId: accessGrant.id, organisationId: organisation.id, expiresAt: accessGrant.expiresAt, reason: accessGrant.reason } };
    }
    const organisations = await this.db.client.membership.findMany({ where: { userId, status: "ACTIVE", organisation: { status: "ACTIVE" } }, select: { role: true, organisation: { select: { id: true, name: true } } } });
    return { user: me, organisations, onboarding: await this.onboardingInProgress(userId) };
  }

  /** Changes the signed-in person's own name (their email is how they sign in and isn't changed here). */
  async updateProfile(userId: string, input: unknown) {
    const { fullName } = parse(ProfileInput, input);
    await this.db.client.user.update({ where: { id: userId }, data: { fullName } });
    await this.audit.recordForUser(userId, { action: "user.profile_updated", objectType: "User", objectId: userId, metadata: { fields: ["fullName"] } });
    return this.current(userId);
  }

  /**
   * Every organisation the signed-in person belongs to, with their role, what it allows and whether
   * it includes admin access. Only their own memberships are read; custom-role names and permissions
   * come with them (read as system, since they span organisations, strictly filtered by user).
   */
  async myOrganisations(userId: string) {
    const rows = await runAsSystem(() => this.db.client.membership.findMany({
      where: { userId, status: { in: ["ACTIVE", "INVITED"] }, organisation: { status: "ACTIVE" } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true, role: true, status: true, createdAt: true,
        organisation: { select: { id: true, name: true } },
        branch: { select: { name: true } },
        customRole: { select: { name: true, permissions: true } },
      },
    }));
    return {
      organisations: rows.map((m) => {
        const permissions = permissionsFor(m.role, m.customRole?.permissions);
        const admin = ADMIN_PERMISSIONS.filter((p) => permissions.includes(p));
        return {
          membershipId: m.id, organisation: m.organisation, status: m.status, since: m.createdAt, branch: m.branch?.name ?? null,
          role: m.role, roleName: m.role === "CUSTOM" ? m.customRole?.name ?? "Custom role" : BUILT_IN_ROLES[m.role as BuiltInRole].label,
          adminAccess: admin.length === ADMIN_PERMISSIONS.length ? "full" : admin.length ? "partial" : "none",
          permissions: permissions.map((key) => ({ key, group: PERMISSIONS[key].group, label: PERMISSIONS[key].label })),
        };
      }),
    };
  }

  /**
   * Onboarding the user has started and not finished, so the web app can resume it. Read in the
   * user's own context: row-level security limits sessions to their owner.
   */
  private async onboardingInProgress(userId: string) {
    const session = await runWithDbContext({ userId }, () => this.db.client.onboardingSession.findFirst({ where: { userId, status: "IN_PROGRESS" }, select: { id: true, step: true, updatedAt: true } }));
    return session;
  }

  /**
   * Password reset started by a platform admin for someone else. Returns the link itself when
   * email is not set up in development (as invitations do), so it can be tested locally.
   */
  async issuePasswordReset(userId: string) {
    const user = await this.db.client.user.findUnique({ where: { id: userId } });
    if (!user || user.disabledAt || user.deletedAt) throw new BadRequestException("Reactivate this account before sending a password reset");
    const development = process.env.NODE_ENV === "development" && !this.email.isConfigured();
    if (!development) this.email.assertConfigured();
    const { token: rawToken, tokenHash } = newToken();
    await this.db.client.$transaction(async (tx) => {
      await tx.passwordResetToken.deleteMany({ where: { userId: user.id, consumedAt: null } });
      await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60) } });
      if (!development) await enqueue(tx, [{ type: "email.account", organisationId: null, payload: { kind: "reset", userId: user.id, tokenEnc: sealToken(rawToken) } }]);
    });
    return development
      ? { sent: false, resetUrl: `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/reset-password?token=${encodeURIComponent(rawToken)}` }
      : { sent: true };
  }

  async verifyEmail(tokenInput: unknown) {
    const parsed = z.object({ token: z.string().min(32).max(256) }).safeParse(tokenInput);
    if (!parsed.success) throw new UnauthorizedException("This verification link is invalid or expired");
    const rawToken = parsed.data.token;
    const tokenHash = hashToken(rawToken);
    const token = await this.db.client.verificationToken.findFirst({ where: { tokenHash, consumedAt: null, expiresAt: { gt: new Date() } }, select: { id: true, userId: true } });
    if (!token) throw new UnauthorizedException("This verification link is invalid or expired");
    await this.db.client.$transaction([
      this.db.client.user.update({ where: { id: token.userId }, data: { emailVerifiedAt: new Date() } }),
      this.db.client.verificationToken.update({ where: { id: token.id }, data: { consumedAt: new Date() } }),
    ]);
    return { verified: true };
  }

  async resendVerification(emailInput: unknown) {
    const parsed = z.object({ email: z.email() }).safeParse(emailInput);
    if (!parsed.success) throw new UnauthorizedException("Invalid request");
    const email = parsed.data.email.trim().toLowerCase();
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: email } });
    if (user && !user.emailVerifiedAt && !user.disabledAt && !user.deletedAt) {
      this.email.assertConfigured();
      const { token: rawToken, tokenHash } = newToken();
      await this.db.client.$transaction(async (tx) => {
        await tx.verificationToken.deleteMany({ where: { userId: user.id, consumedAt: null } });
        await tx.verificationToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24) } });
        await enqueue(tx, [{ type: "email.account", organisationId: null, payload: { kind: "verify", userId: user.id, tokenEnc: sealToken(rawToken) } }]);
      });
    }
    return { accepted: true };
  }

  async requestPasswordReset(emailInput: unknown) {
    const parsed = z.object({ email: z.email() }).safeParse(emailInput);
    if (!parsed.success) throw new BadRequestException("Enter a valid email address");
    const email = parsed.data.email.trim().toLowerCase();
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: email } });
    if (user && !user.disabledAt && !user.deletedAt) {
      this.email.assertConfigured();
      const { token: rawToken, tokenHash } = newToken();
      await this.db.client.$transaction(async (tx) => {
        await tx.passwordResetToken.deleteMany({ where: { userId: user.id, consumedAt: null } });
        await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60) } });
        await enqueue(tx, [{ type: "email.account", organisationId: null, payload: { kind: "reset", userId: user.id, tokenEnc: sealToken(rawToken) } }]);
      });
    }
    return { accepted: true };
  }

  async resetPassword(input: unknown) {
    const data = parse(z.object({ token: z.string().min(32).max(256), password: z.string().min(12).max(128) }), input);
    const tokenHash = hashToken(data.token);
    const token = await this.db.client.passwordResetToken.findFirst({ where: { tokenHash, consumedAt: null, expiresAt: { gt: new Date() } }, select: { id: true, userId: true } });
    if (!token) throw new UnauthorizedException("This password reset link is invalid or expired");
    const passwordHash = await hashPassword(data.password);
    await this.db.client.$transaction(async (tx) => {
      const consumed = await tx.passwordResetToken.updateMany({ where: { id: token.id, consumedAt: null, expiresAt: { gt: new Date() } }, data: { consumedAt: new Date() } });
      if (!consumed.count) throw new UnauthorizedException("This password reset link is invalid or expired");
      await tx.user.update({ where: { id: token.userId }, data: { passwordHash, failedAuthCount: 0, authLockedUntil: null } });
      await tx.session.deleteMany({ where: { userId: token.userId } });
      await tx.mfaChallenge.deleteMany({ where: { userId: token.userId } });
    });
    await this.audit.recordForUser(token.userId, { action: "auth.password_reset", objectType: "User" });
    return { reset: true };
  }
}
