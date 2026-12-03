import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from "@nestjs/common";
import { randomBytes, createHash } from "node:crypto";
import * as argon2 from "argon2";
import { z } from "zod";
import { DatabaseService } from "../core/database.service.js";
import { EmailService } from "./email.service.js";

const Register = z.object({
  fullName: z.string().trim().min(1).max(180),
  email: z.email().transform((value) => value.trim().toLowerCase()),
  password: z.string().min(12).max(128),
  organisationName: z.string().trim().min(2).max(180),
});
const Login = z.object({ email: z.email(), password: z.string().min(1).max(128) });

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException({ code: "VALIDATION_ERROR", issues: result.error.issues.map(({ path, code, message }) => ({ path, code, message })) });
  return result.data;
}

@Injectable()
export class AuthService {
  constructor(private readonly db: DatabaseService, private readonly email: EmailService) {}

  async register(input: unknown) {
    const data = parse(Register, input);
    const developmentBypass = process.env.NODE_ENV === "development" && !this.email.isConfigured();
    const exists = await this.db.client.user.findUnique({ where: { emailNormalized: data.email } });
    if (exists) throw new ConflictException("An account with this email already exists");
    const passwordHash = await argon2.hash(data.password, { type: argon2.argon2id });
    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    const user = await this.db.client.$transaction(async (tx) => {
      const createdUser = await tx.user.create({ data: {
        email: data.email, emailNormalized: data.email, fullName: data.fullName, passwordHash,
        ...(developmentBypass ? { emailVerifiedAt: new Date() } : {}),
      } });
      if (!developmentBypass) await tx.verificationToken.create({ data: { userId: createdUser.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24) } });
      const organisation = await tx.organisation.create({ data: { name: data.organisationName } });
      await tx.membership.create({ data: { organisationId: organisation.id, userId: createdUser.id, role: "OWNER", status: "ACTIVE" } });
      await tx.branch.create({ data: { organisationId: organisation.id, name: "Main branch" } });
      for (const [position, stage] of ["New Lead", "Contacted", "Interested", "Follow-up", "Converted", "Lost"].entries()) {
        await tx.leadStage.create({ data: { organisationId: organisation.id, key: stage.toLowerCase().replaceAll(" ", "_"), name: stage, position, isTerminal: stage === "Converted" || stage === "Lost" } });
      }
      return createdUser;
    });
    if (!developmentBypass) await this.email.sendVerification(user.email, rawToken);
    return { userId: user.id, verificationRequired: !developmentBypass, ...(developmentBypass ? { developmentEmailBypass: true } : { verificationSent: true }) };
  }

  async login(input: unknown) {
    const data = parse(Login, input);
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: data.email.trim().toLowerCase() } });
    if (!user || user.disabledAt || !(await argon2.verify(user.passwordHash, data.password))) throw new UnauthorizedException("Invalid email or password");
    if (!user.emailVerifiedAt) {
      if (process.env.NODE_ENV === "development" && !this.email.isConfigured()) {
        await this.db.client.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
      } else {
        throw new UnauthorizedException("Verify your email before signing in");
      }
    }
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await this.db.client.session.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 14) } });
    const organisations = await this.db.client.membership.findMany({
      where: { userId: user.id, status: "ACTIVE", organisation: { status: "ACTIVE" } },
      select: { role: true, organisation: { select: { id: true, name: true } } },
    });
    return { token, user: { id: user.id, fullName: user.fullName, email: user.email }, organisations };
  }

  async logout(token?: string) {
    if (token) {
      const tokenHash = createHash("sha256").update(token).digest("hex");
      await this.db.client.session.deleteMany({ where: { tokenHash } });
    }
  }

  async current(userId: string) {
    const user = await this.db.client.user.findUnique({ where: { id: userId }, select: { id: true, fullName: true, email: true } });
    if (!user) throw new UnauthorizedException();
    const organisations = await this.db.client.membership.findMany({ where: { userId, status: "ACTIVE", organisation: { status: "ACTIVE" } }, select: { role: true, organisation: { select: { id: true, name: true } } } });
    return { user, organisations };
  }

  async verifyEmail(tokenInput: unknown) {
    const parsed = z.object({ token: z.string().min(32).max(256) }).safeParse(tokenInput);
    if (!parsed.success) throw new UnauthorizedException("This verification link is invalid or expired");
    const rawToken = parsed.data.token;
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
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
      const rawToken = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(rawToken).digest("hex");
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
      const rawToken = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(rawToken).digest("hex");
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
    const tokenHash = createHash("sha256").update(data.token).digest("hex");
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
