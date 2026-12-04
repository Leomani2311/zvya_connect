import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from "@nestjs/common";
import * as argon2 from "argon2";
import { runAsSystem, setDbContext } from "@zyva/database";
import { z } from "zod";
import QRCode from "qrcode";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { createOrganisationDefaults } from "../core/defaults.js";
import { hashToken, newToken } from "../core/tokens.js";
import { decryptSecret, encryptSecret, newRecoveryCodes, newTotpSecret, otpauthUrl, verifyTotp } from "../core/totp.js";
import { parse } from "../core/validation.js";
import { EmailService } from "./email.service.js";

const Register = z.object({
  fullName: z.string().trim().min(1).max(180),
  email: z.email().transform((value) => value.trim().toLowerCase()),
  password: z.string().min(12).max(128),
  organisationName: z.string().trim().min(2).max(180),
});
const Login = z.object({ email: z.email(), password: z.string().min(1).max(128) });

// Verified against when the email is unknown, so failed logins take the same
// time whether or not an account exists (prevents account enumeration by timing).
let dummyPasswordHash: Promise<string> | undefined;
const getDummyPasswordHash = () => (dummyPasswordHash ??= argon2.hash(newToken().token, { type: argon2.argon2id }));

@Injectable()
export class AuthService {
  constructor(private readonly db: DatabaseService, private readonly email: EmailService, private readonly audit: AuditService) {}

  async register(input: unknown) {
    const data = parse(Register, input);
    const developmentBypass = process.env.NODE_ENV === "development" && !this.email.isConfigured();
    const exists = await this.db.client.user.findUnique({ where: { emailNormalized: data.email } });
    if (exists) throw new ConflictException("An account with this email already exists");
    const passwordHash = await argon2.hash(data.password, { type: argon2.argon2id });
    const { token: rawToken, tokenHash } = newToken();
    // System context: the organisation does not exist yet, so no tenant context can cover these writes.
    const user = await runAsSystem(() => this.db.client.$transaction(async (tx) => {
      const createdUser = await tx.user.create({ data: {
        email: data.email, emailNormalized: data.email, fullName: data.fullName, passwordHash,
        ...(developmentBypass ? { emailVerifiedAt: new Date() } : {}),
      } });
      if (!developmentBypass) await tx.verificationToken.create({ data: { userId: createdUser.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24) } });
      const organisation = await tx.organisation.create({ data: { name: data.organisationName } });
      await tx.membership.create({ data: { organisationId: organisation.id, userId: createdUser.id, role: "OWNER", status: "ACTIVE" } });
      await tx.branch.create({ data: { organisationId: organisation.id, name: "Main branch" } });
      await createOrganisationDefaults(tx, organisation.id);
      return createdUser;
    }));
    if (!developmentBypass) await this.email.sendVerification(user.email, rawToken);
    return { userId: user.id, verificationRequired: !developmentBypass, ...(developmentBypass ? { developmentEmailBypass: true } : { verificationSent: true }) };
  }

  async login(input: unknown) {
    const data = parse(Login, input);
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: data.email.trim().toLowerCase() } });
    const passwordValid = await argon2.verify(user?.passwordHash ?? await getDummyPasswordHash(), data.password);
    if (!user || user.disabledAt || !passwordValid) throw new UnauthorizedException("Invalid email or password");
    if (!user.emailVerifiedAt) {
      if (process.env.NODE_ENV === "development" && !this.email.isConfigured()) {
        await this.db.client.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
      } else {
        throw new UnauthorizedException("Verify your email before signing in");
      }
    }
    if (user.mfaEnabledAt) {
      // Password is correct but a second factor is required: issue a 5-minute challenge, not a session.
      const { token: mfaToken, tokenHash } = newToken();
      await this.db.client.mfaChallenge.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 5 * 60 * 1000) } });
      return { mfaRequired: true as const, mfaToken };
    }
    return this.startSession(user, "password");
  }

  /** Second login step: a 6-digit authenticator code or a one-time recovery code. */
  async verifyMfaLogin(input: unknown) {
    const data = parse(z.object({ mfaToken: z.string().min(32).max(256), code: z.string().trim().min(6).max(20) }), input);
    const challenge = await this.db.client.mfaChallenge.findUnique({ where: { tokenHash: hashToken(data.mfaToken) }, include: { user: true } });
    if (!challenge || challenge.consumedAt || challenge.expiresAt <= new Date() || challenge.attempts >= 5 || challenge.user.disabledAt) {
      throw new UnauthorizedException("This sign-in attempt has expired. Sign in again.");
    }
    await this.db.client.mfaChallenge.update({ where: { id: challenge.id }, data: { attempts: { increment: 1 } } });
    const method = await this.checkSecondFactor(challenge.user, data.code);
    if (!method) throw new UnauthorizedException(challenge.attempts + 1 >= 5 ? "Too many incorrect codes. Sign in again." : "Incorrect code");
    await this.db.client.mfaChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
    return this.startSession(challenge.user, method);
  }

  /** Accepts a TOTP code (marking its time step used) or an unused recovery code (marking it used). */
  private async checkSecondFactor(user: { id: string; mfaSecretEnc: string | null; mfaLastStep: number | null }, code: string): Promise<"totp" | "recovery_code" | null> {
    if (!user.mfaSecretEnc) return null;
    if (/^\d{6}$/.test(code)) {
      const step = verifyTotp(decryptSecret(user.mfaSecretEnc), code, user.mfaLastStep);
      if (step === null) return null;
      // Conditional update guards against two concurrent requests both accepting the same code.
      const claimed = await this.db.client.user.updateMany({ where: { id: user.id, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] }, data: { mfaLastStep: step } });
      return claimed.count ? "totp" : null;
    }
    const used = await this.db.client.mfaRecoveryCode.updateMany({ where: { userId: user.id, codeHash: hashToken(code.toLowerCase()), usedAt: null }, data: { usedAt: new Date() } });
    return used.count ? "recovery_code" : null;
  }

  private async startSession(user: { id: string; fullName: string; email: string }, method: string) {
    // The user is now authenticated: let row-level security show their own memberships.
    setDbContext({ userId: user.id });
    const { token, tokenHash } = newToken();
    await this.db.client.$transaction([
      this.db.client.session.deleteMany({ where: { userId: user.id, expiresAt: { lte: new Date() } } }),
      this.db.client.session.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14) } }),
    ]);
    const organisations = await this.db.client.membership.findMany({
      where: { userId: user.id, status: "ACTIVE", organisation: { status: "ACTIVE" } },
      select: { role: true, organisation: { select: { id: true, name: true } } },
    });
    await this.audit.recordForUser(user.id, { action: "auth.login", objectType: "User", metadata: { method } });
    return { token, user: { id: user.id, fullName: user.fullName, email: user.email }, organisations };
  }

  /** Step 1 of turning MFA on: store a new (inactive) secret and return it for the authenticator app. */
  async setupMfa(userId: string) {
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mfaEnabledAt) throw new BadRequestException("Two-step verification is already on");
    const secret = newTotpSecret();
    await this.db.client.user.update({ where: { id: userId }, data: { mfaSecretEnc: encryptSecret(secret), mfaLastStep: null } });
    const url = otpauthUrl(secret, user.email);
    return { secret, otpauthUrl: url, qrDataUrl: await QRCode.toDataURL(url, { margin: 1, width: 220 }) };
  }

  /** Step 2: confirm a code from the app, switch MFA on, and return recovery codes (shown once). */
  async enableMfa(userId: string, input: unknown) {
    const { code } = parse(z.object({ code: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code") }), input);
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mfaEnabledAt) throw new BadRequestException("Two-step verification is already on");
    if (!user.mfaSecretEnc) throw new BadRequestException("Start setup first");
    if (await this.checkSecondFactor(user, code) !== "totp") throw new BadRequestException("That code did not match. Check the time on your phone and try again.");
    const recoveryCodes = newRecoveryCodes();
    await this.db.client.$transaction([
      this.db.client.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.db.client.mfaRecoveryCode.createMany({ data: recoveryCodes.map((rc) => ({ userId, codeHash: hashToken(rc) })) }),
      this.db.client.user.update({ where: { id: userId }, data: { mfaEnabledAt: new Date() } }),
    ]);
    await this.audit.recordForUser(userId, { action: "auth.mfa_enabled", objectType: "User" });
    return { enabled: true, recoveryCodes };
  }

  async disableMfa(userId: string, input: unknown) {
    const { code } = parse(z.object({ code: z.string().trim().min(6).max(20) }), input);
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.mfaEnabledAt) throw new BadRequestException("Two-step verification is not on");
    if (!await this.checkSecondFactor(user, code)) throw new BadRequestException("Incorrect code");
    await this.db.client.$transaction([
      this.db.client.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.db.client.user.update({ where: { id: userId }, data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaLastStep: null } }),
    ]);
    await this.audit.recordForUser(userId, { action: "auth.mfa_disabled", objectType: "User" });
    return { enabled: false };
  }

  async logout(token?: string) {
    if (token) {
      const tokenHash = hashToken(token);
      await this.db.client.session.deleteMany({ where: { tokenHash } });
    }
  }

  async current(userId: string) {
    const found = await this.db.client.user.findUnique({ where: { id: userId }, select: { id: true, fullName: true, email: true, mfaEnabledAt: true, _count: { select: { mfaRecoveryCodes: { where: { usedAt: null } } } } } });
    if (!found) throw new UnauthorizedException();
    const { mfaEnabledAt, _count, ...user } = found;
    const organisations = await this.db.client.membership.findMany({ where: { userId, status: "ACTIVE", organisation: { status: "ACTIVE" } }, select: { role: true, organisation: { select: { id: true, name: true } } } });
    return { user: { ...user, mfaEnabled: Boolean(mfaEnabledAt), recoveryCodesLeft: mfaEnabledAt ? _count.mfaRecoveryCodes : 0 }, organisations };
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
    if (user && !user.emailVerifiedAt && !user.disabledAt) {
      const { token: rawToken, tokenHash } = newToken();
      await this.db.client.$transaction(async (tx) => {
        await tx.verificationToken.deleteMany({ where: { userId: user.id, consumedAt: null } });
        await tx.verificationToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24) } });
      });
      await this.email.sendVerification(user.email, rawToken);
    }
    return { accepted: true };
  }

  async requestPasswordReset(emailInput: unknown) {
    const parsed = z.object({ email: z.email() }).safeParse(emailInput);
    if (!parsed.success) throw new BadRequestException("Enter a valid email address");
    const email = parsed.data.email.trim().toLowerCase();
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: email } });
    if (user && !user.disabledAt) {
      const { token: rawToken, tokenHash } = newToken();
      await this.db.client.$transaction(async (tx) => {
        await tx.passwordResetToken.deleteMany({ where: { userId: user.id, consumedAt: null } });
        await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60) } });
      });
      await this.email.sendPasswordReset(user.email, rawToken);
    }
    return { accepted: true };
  }

  async resetPassword(input: unknown) {
    const data = parse(z.object({ token: z.string().min(32).max(256), password: z.string().min(12).max(128) }), input);
    const tokenHash = hashToken(data.token);
    const token = await this.db.client.passwordResetToken.findFirst({ where: { tokenHash, consumedAt: null, expiresAt: { gt: new Date() } }, select: { id: true, userId: true } });
    if (!token) throw new UnauthorizedException("This password reset link is invalid or expired");
    const passwordHash = await argon2.hash(data.password, { type: argon2.argon2id });
    await this.db.client.$transaction(async (tx) => {
      const consumed = await tx.passwordResetToken.updateMany({ where: { id: token.id, consumedAt: null, expiresAt: { gt: new Date() } }, data: { consumedAt: new Date() } });
      if (!consumed.count) throw new UnauthorizedException("This password reset link is invalid or expired");
      await tx.user.update({ where: { id: token.userId }, data: { passwordHash } });
      await tx.session.deleteMany({ where: { userId: token.userId } });
    });
    return { reset: true };
  }
}
