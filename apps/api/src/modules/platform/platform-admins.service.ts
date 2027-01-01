import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { runAsSystem, type Prisma } from "@zyva/database";
import { z } from "zod";
import { EmailService } from "../auth/email.service.js";
import { DatabaseService } from "../core/database.service.js";
import { hashPassword, verifyPassword } from "../core/password.js";
import { hashToken, newToken } from "../core/tokens.js";
import { parse } from "../core/validation.js";
import { enqueue, sealToken } from "../jobs/jobs.js";
import { adminEmailDomain, assertAdminEmail, isAdminEmail, isPlatformPermission, platformAccessFor, PLATFORM_PERMISSION_KEYS, PLATFORM_PERMISSIONS, SCOPABLE_PERMISSIONS, type PlatformPermission } from "./platform-access.js";
import { recordPlatformAudit, type PlatformActor } from "./platform-audit.js";

type Tx = Prisma.TransactionClient;

/** The admin acting on the team: a super admin, or an admin holding admins.manage. */
export type TeamActor = PlatformActor & { userId: string; superAdmin: boolean; permissions: PlatformPermission[] };

const INVITE_DAYS = 7;
const MAX_ACCESS_DAYS = 366;

/**
 * Keeps at least one active super admin: call inside the transaction that would demote, suspend,
 * remove, disable or delete `userId`, before the change. A transaction-scoped advisory lock makes
 * concurrent changes take turns, so two super admins cannot demote each other at the same moment.
 */
export async function assertSuperAdminRemains(tx: Tx, userId: string) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext('zyva_super_admins'))`;
  const target = await tx.platformAdmin.findUnique({ where: { userId }, select: { superAdmin: true, status: true } });
  if (!target?.superAdmin || target.status !== "ACTIVE") return;
  const others = await tx.platformAdmin.count({ where: { superAdmin: true, status: "ACTIVE", userId: { not: userId }, user: { disabledAt: null, deletedAt: null } } });
  if (!others) throw new BadRequestException("There must always be at least one active super admin. Make someone else a super admin first.");
}

/** Ends a person's admin sessions and any organisation access they hold. */
export async function endPlatformAccess(tx: Tx, userId: string) {
  await tx.session.deleteMany({ where: { userId, OR: [{ platform: true }, { accessGrantId: { not: null } }] } });
  await endOrganisationAccess(tx, userId);
}

/** Ends the organisation workspaces an admin has open (support access), keeping their console session. */
async function endOrganisationAccess(tx: Tx, userId: string) {
  await tx.session.deleteMany({ where: { userId, accessGrantId: { not: null } } });
  await tx.tenantAccessGrant.updateMany({ where: { userId, endedAt: null }, data: { endedAt: new Date() } });
}

// An end date for an admin's access: in the future, at most a year ahead. null: no end.
const AccessUntil = z.coerce.date().nullable().optional().refine((value) => !value || (value.getTime() > Date.now() && value.getTime() < Date.now() + MAX_ACCESS_DAYS * 86_400_000),
  "Access must end in the future, within a year");
const OrganisationIds = z.array(z.uuid()).max(200).optional();

const Grant = {
  superAdmin: z.boolean().default(false),
  roleId: z.uuid().nullable().optional(),
  organisationIds: OrganisationIds,
  accessExpiresAt: AccessUntil,
};
const AdminCreate = z.object({ email: z.email().transform((value) => value.trim().toLowerCase()), ...Grant });
const InviteCreate = AdminCreate;
const AdminUpdate = z.object({
  superAdmin: z.boolean().optional(),
  roleId: z.uuid().nullable().optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
  organisationIds: OrganisationIds,
  accessExpiresAt: AccessUntil,
});
const RoleInput = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(240).nullable().optional(),
  permissions: z.array(z.string()).max(PLATFORM_PERMISSION_KEYS.length).refine((keys) => keys.every(isPlatformPermission), "Unknown permission"),
});
const Token = z.string().min(32).max(256);
const Accept = z.object({
  token: Token,
  password: z.string().min(1).max(128),
  /** Only for a new account. */
  fullName: z.string().trim().min(1).max(180).optional(),
});

const assertId = (id: string) => { if (!z.uuid().safeParse(id).success) throw new NotFoundException(); };
const invalidInvitation = () => new BadRequestException("This invitation link is no longer valid. Ask the admin team for a new one.");

type AccessGrant = { superAdmin: boolean; roleId: string | null; organisationIds: string[]; accessExpiresAt: Date | null };

/**
 * Platform admins, their invitations and platform roles. Super admins can do everything here.
 * An admin with admins.manage can manage admins who are not super admins, but never grant more
 * than they hold themselves, never act on their own access, and never edit roles (a role edit
 * changes everyone who holds it, the editor included).
 */
@Injectable()
export class PlatformAdminsService {
  constructor(private readonly db: DatabaseService, private readonly email: EmailService) {}

  async overview(actor: TeamActor) {
    const [admins, roles, invitations] = await Promise.all([
      this.db.client.platformAdmin.findMany({
        orderBy: [{ superAdmin: "desc" }, { createdAt: "asc" }],
        include: {
          role: { select: { id: true, name: true, permissions: true } },
          scopes: { select: { organisation: { select: { id: true, name: true } } } },
          user: { select: { id: true, email: true, fullName: true, mfaEnabledAt: true, emailVerifiedAt: true, disabledAt: true, deletedAt: true } },
        },
      }),
      this.db.client.platformRole.findMany({ orderBy: { name: "asc" }, include: { _count: { select: { admins: true } } } }),
      this.db.client.platformAdminInvitation.findMany({
        where: { acceptedAt: null, revokedAt: null }, orderBy: { createdAt: "desc" }, take: 100,
        include: { role: { select: { id: true, name: true } } },
      }),
    ]);
    const inviters = await this.names(invitations.map((i) => i.invitedById));
    const organisations = await this.organisationNames(invitations.flatMap((i) => i.organisationIds));
    const now = Date.now();
    return {
      domain: adminEmailDomain(),
      // What the signed-in admin may hand out (the console offers only these).
      canGrant: { superAdmin: actor.superAdmin, editRoles: actor.superAdmin, permissions: actor.superAdmin ? PLATFORM_PERMISSION_KEYS : actor.permissions },
      admins: admins.map(({ user, scopes, ...admin }) => ({
        id: admin.id, userId: user.id, email: user.email, fullName: user.fullName, superAdmin: admin.superAdmin, status: admin.status,
        role: admin.role ? { id: admin.role.id, name: admin.role.name } : null, createdAt: admin.createdAt, mfaEnabled: Boolean(user.mfaEnabledAt),
        organisations: scopes.map((s) => s.organisation), accessExpiresAt: admin.accessExpiresAt, lastActiveAt: admin.lastActiveAt,
        manageable: user.id !== actor.userId && (actor.superAdmin || (!admin.superAdmin && this.within(admin.role?.permissions ?? [], actor))),
        // Why an admin record does not currently give access (shown next to the name).
        blockedBy: user.deletedAt ? "account deleted" : user.disabledAt ? "account suspended" : !user.emailVerifiedAt ? "email not verified"
          : !isAdminEmail(user.email) ? "email not on the admin domain" : admin.accessExpiresAt && admin.accessExpiresAt.getTime() <= now ? "access expired" : null,
      })),
      invitations: invitations.map((i) => ({
        id: i.id, email: i.email, superAdmin: i.superAdmin, role: i.role, accessExpiresAt: i.accessExpiresAt, createdAt: i.createdAt,
        expiresAt: i.expiresAt, expired: i.expiresAt.getTime() <= now, invitedBy: inviters.get(i.invitedById) ?? null,
        organisations: i.organisationIds.map((id) => ({ id, name: organisations.get(id) ?? "Unknown organisation" })),
      })),
      roles: roles.map(({ _count, ...role }) => ({ ...role, adminCount: _count.admins })),
      permissionCatalog: PLATFORM_PERMISSION_KEYS.map((key) => ({ key, ...PLATFORM_PERMISSIONS[key], scopable: SCOPABLE_PERMISSIONS.includes(key) })),
    };
  }

  /** Adds an existing, verified account on the admin domain to the team at once. */
  async create(actor: TeamActor, input: unknown) {
    const data = parse(AdminCreate, input);
    assertAdminEmail(data.email);
    const grant = await this.checkGrant(actor, data);
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: data.email }, include: { platformAdmin: { select: { id: true } } } });
    if (!user) throw new BadRequestException("No account uses this email. Send an invitation instead: it creates the account.");
    if (!user.emailVerifiedAt) throw new BadRequestException("This account has not verified its email yet. Send an invitation instead.");
    if (user.disabledAt || user.deletedAt) throw new BadRequestException("This account is suspended or deleted");
    if (user.platformAdmin) throw new ConflictException("This person is already a platform admin");
    if (user.id === actor.userId) throw new ForbiddenException("You cannot change your own admin access");
    return this.db.client.$transaction(async (tx) => {
      const admin = await this.insertAdmin(tx, user.id, grant, actor.userId);
      await recordPlatformAudit(actor, { action: "platform.admin_added", targetType: "PlatformAdmin", targetId: admin.id, metadata: { userId: user.id, ...this.describe(grant) } }, tx);
      return { id: admin.id };
    });
  }

  async update(actor: TeamActor, id: string, input: unknown) {
    assertId(id);
    const data = parse(AdminUpdate, input);
    const admin = await this.db.client.platformAdmin.findUnique({ where: { id }, include: { role: { select: { permissions: true } }, scopes: { select: { organisationId: true } } } });
    if (!admin) throw new NotFoundException();
    this.assertCanManage(actor, admin);
    const superAdmin = data.superAdmin ?? admin.superAdmin;
    const grant = await this.checkGrant(actor, {
      superAdmin,
      roleId: superAdmin ? null : data.roleId !== undefined ? data.roleId : admin.roleId,
      // Promotion to super admin clears the limits; otherwise unchanged unless given.
      organisationIds: superAdmin ? [] : data.organisationIds ?? admin.scopes.map((s) => s.organisationId),
      accessExpiresAt: superAdmin ? null : data.accessExpiresAt !== undefined ? data.accessExpiresAt : admin.accessExpiresAt,
    }, { keepExpiry: data.accessExpiresAt === undefined ? admin.accessExpiresAt : undefined });
    const before = admin.scopes.map((s) => s.organisationId).sort().join(",");
    const accessChanged = grant.superAdmin !== admin.superAdmin || grant.roleId !== admin.roleId || grant.organisationIds.slice().sort().join(",") !== before;
    return this.db.client.$transaction(async (tx) => {
      if ((admin.superAdmin && !grant.superAdmin) || data.status === "SUSPENDED") await assertSuperAdminRemains(tx, admin.userId);
      await tx.platformAdmin.update({ where: { id }, data: { superAdmin: grant.superAdmin, roleId: grant.roleId, accessExpiresAt: grant.accessExpiresAt, ...(data.status ? { status: data.status } : {}) } });
      await tx.platformAdminScope.deleteMany({ where: { adminId: id, organisationId: { notIn: grant.organisationIds } } });
      if (grant.organisationIds.length) await tx.platformAdminScope.createMany({ data: grant.organisationIds.map((organisationId) => ({ adminId: id, organisationId })), skipDuplicates: true });
      // Fewer rights take effect at once. Console permissions are re-read on every request; open
      // organisation workspaces were granted under the old access, so they end.
      if (data.status === "SUSPENDED" || (admin.superAdmin && !grant.superAdmin)) await endPlatformAccess(tx, admin.userId);
      else if (accessChanged) await endOrganisationAccess(tx, admin.userId);
      const action = data.status === "SUSPENDED" && admin.status !== "SUSPENDED" ? "platform.admin_suspended"
        : data.status === "ACTIVE" && admin.status !== "ACTIVE" ? "platform.admin_reactivated"
        : grant.superAdmin && !admin.superAdmin ? "platform.admin_promoted"
        : !grant.superAdmin && admin.superAdmin ? "platform.admin_demoted" : "platform.admin_updated";
      await recordPlatformAudit(actor, { action, targetType: "PlatformAdmin", targetId: id, metadata: { userId: admin.userId, ...this.describe(grant), status: data.status ?? admin.status } }, tx);
      return { id };
    });
  }

  async remove(actor: TeamActor, id: string) {
    assertId(id);
    const admin = await this.db.client.platformAdmin.findUnique({ where: { id }, include: { role: { select: { permissions: true } } } });
    if (!admin) throw new NotFoundException();
    this.assertCanManage(actor, admin);
    await this.db.client.$transaction(async (tx) => {
      await assertSuperAdminRemains(tx, admin.userId);
      await tx.platformAdmin.delete({ where: { id } });
      await endPlatformAccess(tx, admin.userId);
      await recordPlatformAudit(actor, { action: "platform.admin_removed", targetType: "PlatformAdmin", targetId: id, metadata: { userId: admin.userId, wasSuperAdmin: admin.superAdmin } }, tx);
    });
  }

  // ---------- Invitations ----------

  /**
   * Invites someone on the admin domain by email. The link works once, for 7 days; inviting the
   * same address again replaces the earlier link. Without email set up (development only) the
   * link is returned to show to the inviter.
   */
  async invite(actor: TeamActor, input: unknown) {
    const data = parse(InviteCreate, input);
    assertAdminEmail(data.email);
    const grant = await this.checkGrant(actor, data);
    const existing = await this.db.client.user.findUnique({ where: { emailNormalized: data.email }, select: { id: true, disabledAt: true, deletedAt: true, platformAdmin: { select: { id: true } } } });
    if (existing?.platformAdmin) throw new ConflictException("This person is already a platform admin");
    if (existing?.disabledAt || existing?.deletedAt) throw new BadRequestException("This account is suspended or deleted");
    if (existing?.id === actor.userId) throw new ForbiddenException("You cannot change your own admin access");
    const development = process.env.NODE_ENV === "development" && !this.email.isConfigured();
    if (!development) this.email.assertConfigured();
    const { token, tokenHash } = newToken();
    const invitation = await this.db.client.$transaction(async (tx) => {
      const replaced = await tx.platformAdminInvitation.updateMany({ where: { email: data.email, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date(), revokedById: actor.userId } });
      const created = await tx.platformAdminInvitation.create({ data: {
        email: data.email, superAdmin: grant.superAdmin, roleId: grant.roleId, organisationIds: grant.organisationIds, accessExpiresAt: grant.accessExpiresAt,
        tokenHash, expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000), invitedById: actor.userId,
      } });
      await recordPlatformAudit(actor, { action: "platform.admin_invited", targetType: "PlatformAdminInvitation", targetId: created.id, metadata: { email: data.email, replacedEarlier: replaced.count > 0, ...this.describe(grant) } }, tx);
      if (!development) await enqueue(tx, [{ type: "email.platform_invitation", organisationId: null, payload: { invitationId: created.id, tokenEnc: sealToken(token) } }]);
      return created;
    });
    return { id: invitation.id, ...(development ? { inviteSent: false, inviteUrl: EmailService.platformInvitationUrl(token) } : { inviteSent: true }) };
  }

  async revokeInvitation(actor: TeamActor, id: string) {
    assertId(id);
    const invitation = await this.db.client.platformAdminInvitation.findUnique({ where: { id }, include: { role: { select: { permissions: true } } } });
    if (!invitation) throw new NotFoundException();
    if (!actor.superAdmin && (invitation.superAdmin || !this.within(invitation.role?.permissions ?? [], actor))) throw new ForbiddenException("Only a super admin can withdraw this invitation");
    await this.db.client.$transaction(async (tx) => {
      const revoked = await tx.platformAdminInvitation.updateMany({ where: { id, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date(), revokedById: actor.userId } });
      if (!revoked.count) throw new BadRequestException("This invitation was already accepted or withdrawn");
      await recordPlatformAudit(actor, { action: "platform.admin_invitation_revoked", targetType: "PlatformAdminInvitation", targetId: id, metadata: { email: invitation.email } }, tx);
    });
  }

  /** What an invitation link offers, for the page that accepts it (no sign-in). */
  async invitation(tokenInput: unknown) {
    const invitation = await this.pendingInvitation(parse(Token, tokenInput));
    const [user, inviter] = await Promise.all([
      runAsSystem(() => this.db.client.user.findUnique({ where: { emailNormalized: invitation.email }, select: { fullName: true } })),
      this.names([invitation.invitedById]),
    ]);
    return {
      email: invitation.email, accountExists: Boolean(user), fullName: user?.fullName ?? null, invitedBy: inviter.get(invitation.invitedById)?.fullName ?? null,
      superAdmin: invitation.superAdmin, role: invitation.role?.name ?? null, limitedToOrganisations: invitation.organisationIds.length,
      accessExpiresAt: invitation.accessExpiresAt, expiresAt: invitation.expiresAt,
    };
  }

  /**
   * Accepts an invitation. The link proves the email address is theirs. An existing account must
   * also give its password; otherwise the account is created here (already verified). Two-step
   * verification is then set up at the first admin console sign-in, as for every admin.
   */
  async acceptInvitation(input: unknown, actor: { ip: string; userAgent?: string | null }) {
    const data = parse(Accept, input);
    const invitation = await this.pendingInvitation(data.token);
    assertAdminEmail(invitation.email);
    const existing = await runAsSystem(() => this.db.client.user.findUnique({ where: { emailNormalized: invitation.email }, include: { platformAdmin: { select: { id: true } } } }));
    if (existing?.platformAdmin) throw new ConflictException("This account is already a platform admin. Sign in to the admin console.");
    if (existing?.disabledAt || existing?.deletedAt) throw new BadRequestException("This account is suspended or deleted");
    if (existing && !await verifyPassword(existing.passwordHash, data.password)) throw new UnauthorizedException("That is not the password for this account");
    if (!existing) {
      if (!data.fullName) throw new BadRequestException("Enter your name");
      if (data.password.length < 12) throw new BadRequestException("Choose a password of at least 12 characters");
    }
    // The inviter must still be allowed to give this access: someone who lost rights since
    // inviting cannot pass them on.
    const inviterAccess = await platformAccessFor(invitation.invitedById);
    if (!inviterAccess || !(inviterAccess.superAdmin || inviterAccess.permissions.includes("admins.manage"))) throw invalidInvitation();
    const grant: AccessGrant = { superAdmin: invitation.superAdmin, roleId: invitation.roleId, organisationIds: invitation.organisationIds, accessExpiresAt: invitation.accessExpiresAt };
    await this.checkGrant({ userId: invitation.invitedById, superAdmin: inviterAccess.superAdmin, permissions: inviterAccess.permissions }, grant, { accepting: true });
    const passwordHash = existing ? null : await hashPassword(data.password);
    const created = await runAsSystem(() => this.db.client.$transaction(async (tx) => {
      const now = new Date();
      const claimed = await tx.platformAdminInvitation.updateMany({ where: { id: invitation.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } }, data: { acceptedAt: now } });
      if (!claimed.count) throw invalidInvitation();
      const user = existing
        ? await tx.user.update({ where: { id: existing.id }, data: { emailVerifiedAt: existing.emailVerifiedAt ?? now } })
        : await tx.user.create({ data: { email: invitation.email, emailNormalized: invitation.email, fullName: data.fullName!, passwordHash: passwordHash!, emailVerifiedAt: now } });
      await tx.platformAdminInvitation.update({ where: { id: invitation.id }, data: { acceptedUserId: user.id } });
      const admin = await this.insertAdmin(tx, user.id, grant, invitation.invitedById);
      const who = { userId: user.id, ip: actor.ip, userAgent: actor.userAgent ?? null };
      await recordPlatformAudit(who, { action: "platform.admin_invitation_accepted", targetType: "PlatformAdminInvitation", targetId: invitation.id, metadata: { accountCreated: !existing, invitedBy: invitation.invitedById } }, tx);
      await recordPlatformAudit(who, { action: "platform.admin_added", targetType: "PlatformAdmin", targetId: admin.id, metadata: { userId: user.id, viaInvitation: invitation.id, ...this.describe(grant) } }, tx);
      return user;
    }));
    return { email: created.email, mfaSetupRequired: !created.mfaEnabledAt };
  }

  // ---------- Roles (super admins only) ----------

  async createRole(actor: PlatformActor, input: unknown) {
    const data = parse(RoleInput, input);
    if (await this.db.client.platformRole.findUnique({ where: { name: data.name } })) throw new ConflictException("A role with this name exists");
    return this.db.client.$transaction(async (tx) => {
      const role = await tx.platformRole.create({ data: { name: data.name, description: data.description ?? null, permissions: [...new Set(data.permissions)] } });
      await recordPlatformAudit(actor, { action: "platform.role_created", targetType: "PlatformRole", targetId: role.id, metadata: { name: role.name, permissions: role.permissions } }, tx);
      return role;
    });
  }

  async updateRole(actor: PlatformActor, id: string, input: unknown) {
    await this.findRole(id);
    const data = parse(RoleInput.partial(), input);
    if (data.name) {
      const clash = await this.db.client.platformRole.findUnique({ where: { name: data.name } });
      if (clash && clash.id !== id) throw new ConflictException("A role with this name exists");
    }
    return this.db.client.$transaction(async (tx) => {
      const role = await tx.platformRole.update({ where: { id }, data: { ...data, ...(data.permissions ? { permissions: [...new Set(data.permissions)] } : {}) } });
      await recordPlatformAudit(actor, { action: "platform.role_updated", targetType: "PlatformRole", targetId: id, metadata: { name: role.name, permissions: role.permissions } }, tx);
      return role;
    });
  }

  async deleteRole(actor: PlatformActor, id: string) {
    const role = await this.findRole(id);
    const holders = await this.db.client.platformAdmin.count({ where: { roleId: id } });
    if (holders) throw new ConflictException(`${holders} admin${holders === 1 ? " has" : "s have"} this role. Give them another role first.`);
    await this.db.client.$transaction(async (tx) => {
      // Pending invitations for this role can no longer be honoured.
      const withdrawn = await tx.platformAdminInvitation.updateMany({ where: { roleId: id, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date(), revokedById: actor.userId } });
      await tx.platformRole.delete({ where: { id } });
      await recordPlatformAudit(actor, { action: "platform.role_deleted", targetType: "PlatformRole", targetId: id, metadata: { name: role.name, invitationsWithdrawn: withdrawn.count } }, tx);
    });
  }

  // ---------- Rules ----------

  /** True when every permission is one the actor holds (a super admin holds all). */
  private within(permissions: string[], actor: Pick<TeamActor, "superAdmin" | "permissions">) {
    return actor.superAdmin || permissions.every((p) => (actor.permissions as string[]).includes(p));
  }

  /** Who the actor may change: never themselves; without super admin, nobody with more rights. */
  private assertCanManage(actor: TeamActor, target: { userId: string; superAdmin: boolean; role: { permissions: string[] } | null }) {
    if (target.userId === actor.userId) throw new ForbiddenException("You cannot change your own admin access. Ask another admin.");
    if (actor.superAdmin) return;
    if (target.superAdmin) throw new ForbiddenException("Only a super admin can change a super admin");
    if (!this.within(target.role?.permissions ?? [], actor)) throw new ForbiddenException("This admin has permissions you do not hold, so only a super admin can change them");
  }

  /**
   * Checks the access being given: a super admin, or a role, never both; a role only with
   * permissions the actor holds; organisations that exist; and no limits on super admins.
   */
  private async checkGrant(actor: Pick<TeamActor, "userId" | "superAdmin" | "permissions">, input: { superAdmin?: boolean; roleId?: string | null; organisationIds?: string[]; accessExpiresAt?: Date | null },
    options: { keepExpiry?: Date | null; accepting?: boolean } = {}): Promise<AccessGrant> {
    const superAdmin = input.superAdmin ?? false;
    const organisationIds = [...new Set(input.organisationIds ?? [])];
    const accessExpiresAt = input.accessExpiresAt ?? null;
    if (superAdmin) {
      if (!actor.superAdmin) throw new ForbiddenException("Only a super admin can make someone a super admin");
      if (organisationIds.length || accessExpiresAt) throw new BadRequestException("Super admins cannot be limited to some organisations or given an end date");
      return { superAdmin: true, roleId: null, organisationIds: [], accessExpiresAt: null };
    }
    if (!input.roleId) throw new BadRequestException("Choose a role, or make them a super admin");
    const role = await runAsSystem(() => this.db.client.platformRole.findUnique({ where: { id: input.roleId! } }));
    if (!role) throw options.accepting ? invalidInvitation() : new BadRequestException("That role does not exist");
    if (!this.within(role.permissions, actor)) {
      if (options.accepting) throw invalidInvitation();
      throw new ForbiddenException("This role has permissions you do not hold, so you cannot give it");
    }
    if (organisationIds.length) {
      const found = await runAsSystem(() => this.db.client.organisation.count({ where: { id: { in: organisationIds }, status: { not: "DELETED" } } }));
      if (found !== organisationIds.length) throw options.accepting ? invalidInvitation() : new BadRequestException("One of those organisations does not exist");
    }
    // An unchanged past end date stays (it already blocks access); a new one must be in the future.
    if (accessExpiresAt && options.keepExpiry === undefined && accessExpiresAt.getTime() <= Date.now() && !options.accepting) throw new BadRequestException("Access must end in the future");
    if (options.accepting && accessExpiresAt && accessExpiresAt.getTime() <= Date.now()) throw invalidInvitation();
    return { superAdmin: false, roleId: role.id, organisationIds, accessExpiresAt };
  }

  private async insertAdmin(tx: Tx, userId: string, grant: AccessGrant, createdById: string) {
    const admin = await tx.platformAdmin.create({ data: { userId, superAdmin: grant.superAdmin, roleId: grant.roleId, accessExpiresAt: grant.accessExpiresAt, createdById } });
    if (grant.organisationIds.length) await tx.platformAdminScope.createMany({ data: grant.organisationIds.map((organisationId) => ({ adminId: admin.id, organisationId })) });
    return admin;
  }

  private describe(grant: AccessGrant) {
    return { superAdmin: grant.superAdmin, roleId: grant.roleId, organisationIds: grant.organisationIds, accessExpiresAt: grant.accessExpiresAt?.toISOString() ?? null };
  }

  private async pendingInvitation(token: string) {
    const invitation = await runAsSystem(() => this.db.client.platformAdminInvitation.findUnique({ where: { tokenHash: hashToken(token) }, include: { role: { select: { name: true } } } }));
    if (!invitation || invitation.acceptedAt || invitation.revokedAt || invitation.expiresAt.getTime() <= Date.now()) throw invalidInvitation();
    return invitation;
  }

  private async names(ids: string[]) {
    const unique = [...new Set(ids)];
    const users = unique.length ? await runAsSystem(() => this.db.client.user.findMany({ where: { id: { in: unique } }, select: { id: true, fullName: true, email: true } })) : [];
    return new Map(users.map((u) => [u.id, u]));
  }

  private async organisationNames(ids: string[]) {
    const unique = [...new Set(ids)];
    const rows = unique.length ? await this.db.client.organisation.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } }) : [];
    return new Map(rows.map((o) => [o.id, o.name]));
  }

  private async findRole(id: string) {
    assertId(id);
    const role = await this.db.client.platformRole.findUnique({ where: { id } });
    if (!role) throw new BadRequestException("That role does not exist");
    return role;
  }
}
