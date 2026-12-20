import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { hashPassword } from "../core/password.js";
import { runAsSystem, type MembershipRole, type Prisma } from "@zyva/database";
import { z } from "zod";
import { EmailService } from "../auth/email.service.js";
import { AuditService, changedFields } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { assertWithinLimit } from "../core/limits.js";
import { BUILT_IN_ROLES, PERMISSIONS, PERMISSION_KEYS, isPermission, permissionsFor, type BuiltInRole, type Permission } from "../core/permissions.js";
import type { Ctx } from "../core/request-context.js";
import { hashToken, newToken } from "../core/tokens.js";
import { parse } from "../core/validation.js";
import { enqueue, sealToken } from "../jobs/jobs.js";

const INVITE_DAYS = 7;
const ROLE_VALUES = ["OWNER", "ADMIN", "MARKETING_MANAGER", "SALES_MANAGER", "SUPPORT_EXECUTIVE", "ANALYST", "CUSTOM"] as const;
export const CATEGORY_COLORS = ["blue", "purple", "mint", "peach", "pink", "slate"] as const;

const optionalId = z.uuid().nullable().optional();
const name = z.string().trim().min(1).max(80);
const description = z.string().trim().max(240).nullable().optional().transform((v) => v || null);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use 24-hour HH:MM");
const shiftIds = z.array(z.uuid()).max(20).optional().transform((ids) => ids && [...new Set(ids)]);

const Invite = z.object({
  fullName: z.string().trim().min(1).max(180),
  email: z.email().transform((value) => value.trim().toLowerCase()),
  role: z.enum(ROLE_VALUES), customRoleId: optionalId, teamCategoryId: optionalId, branchId: optionalId, shiftIds,
});
const UpdateMember = z.object({
  role: z.enum(ROLE_VALUES).optional(), customRoleId: optionalId, teamCategoryId: optionalId, branchId: optionalId, shiftIds,
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
});
const RoleInput = z.object({
  name, description,
  permissions: z.array(z.string()).max(PERMISSION_KEYS.length).refine((list) => list.every(isPermission), "Unknown permission")
    .transform((list) => [...new Set(list)]),
});
const CategoryInput = z.object({ name, description, color: z.enum(CATEGORY_COLORS).default("blue") });
const ShiftInput = z.object({
  name, branchId: optionalId, startTime: time, endTime: time,
  days: z.array(z.number().int().min(0).max(6)).min(1, "Pick at least one day").max(7).transform((d) => [...new Set(d)].sort()),
  active: z.boolean().optional(),
});
const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002";
const assertId = (id: string) => { if (!z.uuid().safeParse(id).success) throw new NotFoundException(); };

type MemberRow = Prisma.MembershipGetPayload<{ include: typeof memberInclude }>;
const memberInclude = {
  user: { select: { id: true, fullName: true, email: true, emailVerifiedAt: true } },
  customRole: { select: { id: true, name: true, permissions: true } },
  teamCategory: { select: { id: true, name: true, color: true } },
  branch: { select: { id: true, name: true } },
  shiftAssignments: { select: { shiftId: true } },
} satisfies Prisma.MembershipInclude;

/**
 * Team management: members and invitations, custom roles, team categories and shifts.
 * Every route is tenant-scoped (TenantGuard + row-level security) except the two public invitation steps.
 */
@Injectable()
export class TeamService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly email: EmailService) {}

  /** The signed-in member's own access, for showing or hiding controls in the UI. */
  async access(ctx: Ctx) {
    // A platform admin who switched in has no membership here.
    const membership = ctx.membershipId
      ? await this.db.client.membership.findFirst({ where: { organisationId: ctx.organisationId, id: ctx.membershipId }, include: { customRole: { select: { name: true } } } })
      : null;
    const role = (ctx.role ?? "ANALYST") as MembershipRole;
    const roleName = ctx.platformAccess ? "Platform admin" : role === "CUSTOM" ? membership?.customRole?.name ?? "Custom role" : BUILT_IN_ROLES[role as BuiltInRole].label;
    return { membershipId: ctx.membershipId ?? null, role, roleName, permissions: ctx.permissions ?? [], features: ctx.features ?? null, platformAccess: Boolean(ctx.platformAccess) };
  }

  /** Everything the Team page shows, in one request. */
  async overview(ctx: Ctx) {
    const organisationId = ctx.organisationId;
    const [members, roles, categories, shifts, branches] = await Promise.all([
      this.db.client.membership.findMany({ where: { organisationId }, orderBy: { createdAt: "asc" }, include: memberInclude }),
      this.db.client.role.findMany({ where: { organisationId }, orderBy: { name: "asc" }, include: { _count: { select: { memberships: true } } } }),
      this.db.client.teamCategory.findMany({ where: { organisationId }, orderBy: { name: "asc" }, include: { _count: { select: { memberships: true, leads: { where: { status: "OPEN", deletedAt: null } } } } } }),
      this.db.client.shift.findMany({ where: { organisationId }, orderBy: [{ startTime: "asc" }, { name: "asc" }], include: { branch: { select: { id: true, name: true } }, _count: { select: { assignments: true } } } }),
      this.db.client.branch.findMany({ where: { organisationId, active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    ]);
    return {
      members: members.map((m) => this.presentMember(m, ctx)),
      roles: roles.map(({ _count, ...role }) => ({ ...role, memberCount: _count.memberships })),
      categories: categories.map(({ _count, ...category }) => ({ ...category, memberCount: _count.memberships, openLeadCount: _count.leads })),
      shifts: shifts.map(({ _count, ...shift }) => ({ ...shift, memberCount: _count.assignments })),
      branches,
      builtInRoles: Object.entries(BUILT_IN_ROLES).map(([key, role]) => ({ key, label: role.label, permissions: role.permissions })),
      permissionCatalog: PERMISSION_KEYS.map((key) => ({ key, ...PERMISSIONS[key] })),
      categoryColors: CATEGORY_COLORS,
    };
  }

  private presentMember(m: MemberRow, ctx: Ctx) {
    return {
      id: m.id, userId: m.user.id, fullName: m.user.fullName, email: m.user.email, status: m.status,
      role: m.role, roleName: m.role === "CUSTOM" ? m.customRole?.name ?? "Custom role" : BUILT_IN_ROLES[m.role].label,
      customRole: m.customRole ? { id: m.customRole.id, name: m.customRole.name } : null,
      category: m.teamCategory, branch: m.branch, shiftIds: m.shiftAssignments.map((a) => a.shiftId),
      invitedAt: m.status === "INVITED" ? m.updatedAt : null,
      inviteExpired: m.status === "INVITED" && (!m.inviteExpiresAt || m.inviteExpiresAt <= new Date()),
      joinedAt: m.createdAt, isYou: m.userId === ctx.userId,
    };
  }

  // ---------- Members ----------

  async invite(ctx: Ctx, input: unknown) {
    const data = parse(Invite, input);
    const access = await this.resolveRole(ctx, data.role, data.customRoleId);
    this.assertCanGrant(ctx, data.role, access.permissions);
    await this.checkReferences(ctx.organisationId, data);

    const existingUser = await this.db.client.user.findUnique({ where: { emailNormalized: data.email } });
    if (existingUser?.disabledAt || existingUser?.deletedAt) throw new BadRequestException("This account has been disabled");
    if (existingUser) {
      const existing = await this.db.client.membership.findFirst({ where: { organisationId: ctx.organisationId, userId: existingUser.id }, select: { status: true } });
      if (existing) throw new ConflictException(existing.status === "INVITED" ? "This person already has a pending invitation. Resend it from their row." : "This person is already a member of this organisation");
    }
    // Placeholder password nobody knows; the person sets their own when they accept.
    const placeholderHash = existingUser ? null : await hashPassword(newToken().token);
    const { token, tokenHash } = newToken();
    const developmentLink = this.developmentInviteLink(token);
    const membership = await this.db.client.$transaction(async (tx) => {
      await assertWithinLimit(tx, ctx.organisationId, "users");
      const user = existingUser ?? await tx.user.create({ data: { email: data.email, emailNormalized: data.email, fullName: data.fullName, passwordHash: placeholderHash! } });
      const created = await tx.membership.create({ data: {
        organisationId: ctx.organisationId, userId: user.id, role: data.role, customRoleId: access.customRoleId,
        teamCategoryId: data.teamCategoryId ?? null, branchId: data.branchId ?? null, status: "INVITED",
        inviteTokenHash: tokenHash, inviteExpiresAt: this.inviteExpiry(), invitedById: ctx.userId, inviteCreatedUser: !existingUser,
      } });
      if (data.shiftIds?.length) await tx.shiftAssignment.createMany({ data: data.shiftIds.map((shiftId) => ({ organisationId: ctx.organisationId, shiftId, membershipId: created.id })) });
      await this.audit.record(ctx, { action: "team.member_invited", objectType: "Membership", objectId: created.id, metadata: { role: data.role } }, tx);
      if (!developmentLink) await this.queueInvitation(tx, ctx.organisationId, created.id, token);
      return created;
    });
    return { memberId: membership.id, ...(developmentLink ?? { inviteSent: true }) };
  }

  async resendInvite(ctx: Ctx, membershipId: string) {
    const member = await this.findMember(ctx, membershipId);
    if (member.status !== "INVITED") throw new BadRequestException("This person has already joined");
    this.assertCanManage(ctx, member);
    const { token, tokenHash } = newToken();
    const developmentLink = this.developmentInviteLink(token);
    await this.db.client.$transaction(async (tx) => {
      await tx.membership.update({ where: { id: member.id }, data: { inviteTokenHash: tokenHash, inviteExpiresAt: this.inviteExpiry() } });
      await this.audit.record(ctx, { action: "team.invite_resent", objectType: "Membership", objectId: member.id }, tx);
      if (!developmentLink) await this.queueInvitation(tx, ctx.organisationId, member.id, token);
    });
    return developmentLink ?? { inviteSent: true };
  }

  async updateMember(ctx: Ctx, membershipId: string, input: unknown) {
    const data = parse(UpdateMember, input);
    const member = await this.findMember(ctx, membershipId);
    if (member.userId === ctx.userId) throw new ForbiddenException("You can't change your own access. Ask another owner or admin.");
    this.assertCanManage(ctx, member);

    const update: Prisma.MembershipUncheckedUpdateInput = {};
    if (data.role !== undefined || data.customRoleId !== undefined) {
      const role = data.role ?? member.role;
      const access = await this.resolveRole(ctx, role, data.customRoleId === undefined ? member.customRoleId : data.customRoleId);
      this.assertCanGrant(ctx, role, access.permissions);
      if (member.role === "OWNER" && role !== "OWNER") await this.assertAnotherOwner(ctx, member.id);
      update.role = role; update.customRoleId = access.customRoleId;
    }
    if (data.status !== undefined && member.status !== "INVITED") {
      if (data.status === "SUSPENDED" && member.role === "OWNER") await this.assertAnotherOwner(ctx, member.id);
      update.status = data.status;
    }
    await this.checkReferences(ctx.organisationId, data);
    if (data.teamCategoryId !== undefined) update.teamCategoryId = data.teamCategoryId;
    if (data.branchId !== undefined) update.branchId = data.branchId;

    await this.db.client.$transaction(async (tx) => {
      if (Object.keys(update).length) await tx.membership.update({ where: { id: member.id }, data: update });
      if (data.shiftIds) {
        await tx.shiftAssignment.deleteMany({ where: { organisationId: ctx.organisationId, membershipId: member.id } });
        if (data.shiftIds.length) await tx.shiftAssignment.createMany({ data: data.shiftIds.map((shiftId) => ({ organisationId: ctx.organisationId, shiftId, membershipId: member.id })) });
      }
      // Suspension takes effect on the member's next request: TenantGuard only admits ACTIVE memberships.
      await this.audit.record(ctx, { action: "team.member_updated", objectType: "Membership", objectId: member.id, metadata: { fields: changedFields(data) } }, tx);
    });
    return this.presentMember(await this.findMember(ctx, member.id), ctx);
  }

  async removeMember(ctx: Ctx, membershipId: string) {
    const member = await this.findMember(ctx, membershipId);
    if (member.userId === ctx.userId) throw new ForbiddenException("You can't remove yourself from the organisation");
    this.assertCanManage(ctx, member);
    if (member.role === "OWNER") await this.assertAnotherOwner(ctx, member.id);
    await this.db.client.$transaction(async (tx) => {
      await tx.shiftAssignment.deleteMany({ where: { organisationId: ctx.organisationId, membershipId: member.id } });
      await tx.membership.delete({ where: { id: member.id } });
      await this.audit.record(ctx, { action: "team.member_removed", objectType: "Membership", objectId: member.id, metadata: { role: member.role } }, tx);
    });
  }

  // ---------- Custom roles (owners only, enforced on the route) ----------

  async createRole(ctx: Ctx, input: unknown) {
    const data = parse(RoleInput, input);
    try {
      const role = await this.db.client.role.create({ data: { organisationId: ctx.organisationId, ...data } });
      await this.audit.record(ctx, { action: "team.role_created", objectType: "Role", objectId: role.id, metadata: { permissions: data.permissions } });
      return role;
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A role with that name already exists"); throw e; }
  }

  async updateRole(ctx: Ctx, roleId: string, input: unknown) {
    assertId(roleId);
    const data = parse(RoleInput.partial(), input);
    const existing = await this.db.client.role.findFirst({ where: { organisationId: ctx.organisationId, id: roleId } });
    if (!existing) throw new NotFoundException();
    try {
      const role = await this.db.client.role.update({ where: { id: existing.id }, data });
      await this.audit.record(ctx, { action: "team.role_updated", objectType: "Role", objectId: role.id, metadata: { fields: changedFields(data), ...(data.permissions ? { permissions: data.permissions } : {}) } });
      return role;
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A role with that name already exists"); throw e; }
  }

  async deleteRole(ctx: Ctx, roleId: string) {
    assertId(roleId);
    const role = await this.db.client.role.findFirst({ where: { organisationId: ctx.organisationId, id: roleId }, include: { _count: { select: { memberships: true } } } });
    if (!role) throw new NotFoundException();
    if (role._count.memberships) throw new ConflictException(`${role._count.memberships} member(s) still have this role. Give them another role first.`);
    await this.db.client.role.delete({ where: { id: role.id } });
    await this.audit.record(ctx, { action: "team.role_deleted", objectType: "Role", objectId: role.id });
  }

  // ---------- Team categories ----------

  async createCategory(ctx: Ctx, input: unknown) {
    const data = parse(CategoryInput, input);
    try {
      const category = await this.db.client.teamCategory.create({ data: { organisationId: ctx.organisationId, ...data } });
      await this.audit.record(ctx, { action: "team.category_created", objectType: "TeamCategory", objectId: category.id });
      return category;
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A category with that name already exists"); throw e; }
  }

  async updateCategory(ctx: Ctx, categoryId: string, input: unknown) {
    assertId(categoryId);
    const data = parse(CategoryInput.partial(), input);
    const existing = await this.db.client.teamCategory.findFirst({ where: { organisationId: ctx.organisationId, id: categoryId } });
    if (!existing) throw new NotFoundException();
    try {
      const category = await this.db.client.teamCategory.update({ where: { id: existing.id }, data });
      await this.audit.record(ctx, { action: "team.category_updated", objectType: "TeamCategory", objectId: category.id, metadata: { fields: changedFields(data) } });
      return category;
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A category with that name already exists"); throw e; }
  }

  /** Members and leads in the category stay, just without a category. Refused while an automation rule uses it. */
  async deleteCategory(ctx: Ctx, categoryId: string) {
    assertId(categoryId);
    const category = await this.db.client.teamCategory.findFirst({ where: { organisationId: ctx.organisationId, id: categoryId } });
    if (!category) throw new NotFoundException();
    const rules = await this.db.client.automationRule.findMany({ where: { organisationId: ctx.organisationId }, select: { name: true, actions: true } });
    const usedBy = rules.filter((r) => JSON.stringify(r.actions).includes(category.id)).map((r) => `"${r.name}"`);
    if (usedBy.length) throw new ConflictException(`Automation rule ${usedBy.join(", ")} uses this category. Change the rule first.`);
    await this.db.client.$transaction(async (tx) => {
      await tx.membership.updateMany({ where: { organisationId: ctx.organisationId, teamCategoryId: category.id }, data: { teamCategoryId: null } });
      await tx.lead.updateMany({ where: { organisationId: ctx.organisationId, teamCategoryId: category.id }, data: { teamCategoryId: null } });
      await tx.teamCategory.delete({ where: { id: category.id } });
      await this.audit.record(ctx, { action: "team.category_deleted", objectType: "TeamCategory", objectId: category.id }, tx);
    });
  }

  // ---------- Shifts ----------

  async createShift(ctx: Ctx, input: unknown) {
    const data = parse(ShiftInput, input);
    await this.checkReferences(ctx.organisationId, data);
    try {
      const shift = await this.db.client.shift.create({ data: { organisationId: ctx.organisationId, ...data, branchId: data.branchId ?? null } });
      await this.audit.record(ctx, { action: "team.shift_created", objectType: "Shift", objectId: shift.id });
      return shift;
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A shift with that name already exists"); throw e; }
  }

  async updateShift(ctx: Ctx, shiftId: string, input: unknown) {
    assertId(shiftId);
    const data = parse(ShiftInput.partial(), input);
    const existing = await this.db.client.shift.findFirst({ where: { organisationId: ctx.organisationId, id: shiftId } });
    if (!existing) throw new NotFoundException();
    await this.checkReferences(ctx.organisationId, data);
    try {
      const shift = await this.db.client.shift.update({ where: { id: existing.id }, data });
      await this.audit.record(ctx, { action: "team.shift_updated", objectType: "Shift", objectId: shift.id, metadata: { fields: changedFields(data) } });
      return shift;
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A shift with that name already exists"); throw e; }
  }

  async deleteShift(ctx: Ctx, shiftId: string) {
    assertId(shiftId);
    const shift = await this.db.client.shift.findFirst({ where: { organisationId: ctx.organisationId, id: shiftId } });
    if (!shift) throw new NotFoundException();
    await this.db.client.$transaction(async (tx) => {
      await tx.shiftAssignment.deleteMany({ where: { organisationId: ctx.organisationId, shiftId: shift.id } });
      await tx.shift.delete({ where: { id: shift.id } });
      await this.audit.record(ctx, { action: "team.shift_deleted", objectType: "Shift", objectId: shift.id }, tx);
    });
  }

  // ---------- Public invitation steps (no session; the token is the credential) ----------

  async lookupInvitation(input: unknown) {
    const invitation = await this.findInvitation(input);
    return {
      organisationName: invitation.organisation.name, email: invitation.user.email, fullName: invitation.user.fullName,
      needsAccount: this.needsAccount(invitation),
    };
  }

  async acceptInvitation(input: unknown) {
    const invitation = await this.findInvitation(input);
    const needsAccount = this.needsAccount(invitation);
    const data = parse(z.object({
      token: z.string(),
      fullName: needsAccount ? z.string().trim().min(1).max(180) : z.unknown().optional(),
      password: needsAccount ? z.string().min(12, "Use at least 12 characters").max(128) : z.unknown().optional(),
    }), input);
    const passwordHash = needsAccount ? await hashPassword(String(data.password)) : null;
    // System context: the person is not signed in, so there is no tenant context yet.
    await runAsSystem(() => this.db.client.$transaction(async (tx) => {
      const claimed = await tx.membership.updateMany({
        where: { id: invitation.id, status: "INVITED", inviteTokenHash: invitation.inviteTokenHash, inviteExpiresAt: { gt: new Date() } },
        data: { status: "ACTIVE", inviteTokenHash: null, inviteExpiresAt: null },
      });
      if (!claimed.count) throw new UnauthorizedException("This invitation link is invalid or has expired");
      if (passwordHash) {
        // Opening the emailed link proves the address. An account nobody had proved it for may have been
        // registered by someone else in advance ("pre-hijacking"), so the person who received the email
        // sets the password, and anything else the earlier registrant could have set up is wiped.
        const claimedAccount = await tx.user.updateMany({ where: { id: invitation.userId, emailVerifiedAt: null }, data: {
          emailVerifiedAt: new Date(), passwordHash, fullName: String(data.fullName),
          mfaEnabledAt: null, mfaSecretEnc: null, mfaLastStep: null, failedAuthCount: 0, authLockedUntil: null,
        } });
        if (!claimedAccount.count) throw new ConflictException("This account was confirmed meanwhile. Open the invitation link again.");
        await tx.session.deleteMany({ where: { userId: invitation.userId } });
        await tx.mfaRecoveryCode.deleteMany({ where: { userId: invitation.userId } });
        await tx.mfaChallenge.deleteMany({ where: { userId: invitation.userId } });
        await tx.verificationToken.deleteMany({ where: { userId: invitation.userId } });
        await tx.passwordResetToken.deleteMany({ where: { userId: invitation.userId } });
      }
      await this.audit.record({ organisationId: invitation.organisationId, userId: invitation.userId }, { action: "team.invite_accepted", objectType: "Membership", objectId: invitation.id }, tx);
    }));
    return { accepted: true, email: invitation.user.email, organisationName: invitation.organisation.name };
  }

  // ---------- Helpers ----------

  private async findInvitation(input: unknown) {
    const parsed = z.object({ token: z.string().min(32).max(256) }).safeParse(input);
    if (!parsed.success) throw new UnauthorizedException("This invitation link is invalid or has expired");
    const invitation = await runAsSystem(() => this.db.client.membership.findUnique({
      where: { inviteTokenHash: hashToken(parsed.data.token) },
      include: { organisation: { select: { name: true, status: true } }, user: { select: { email: true, fullName: true, emailVerifiedAt: true, disabledAt: true } } },
    }));
    if (!invitation || invitation.status !== "INVITED" || !invitation.inviteExpiresAt || invitation.inviteExpiresAt <= new Date()
      || invitation.organisation.status !== "ACTIVE" || invitation.user.disabledAt) {
      throw new UnauthorizedException("This invitation link is invalid or has expired");
    }
    return invitation;
  }

  /**
   * An account whose email address nobody has proved: accepting sets the person's name and password.
   * This includes accounts registered (but never verified) before the invitation, which may not belong
   * to the person who receives the invitation email.
   */
  private needsAccount(invitation: { user: { emailVerifiedAt: Date | null } }) {
    return !invitation.user.emailVerifiedAt;
  }

  private inviteExpiry() { return new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000); }

  /**
   * Without an email provider in development, the link is handed back so it can be copied manually.
   * Otherwise null, after checking that email is set up (before anything is saved).
   */
  private developmentInviteLink(token: string) {
    if (process.env.NODE_ENV === "development" && !this.email.isConfigured()) return { inviteSent: false, inviteUrl: EmailService.invitationUrl(token) };
    this.email.assertConfigured();
    return null;
  }

  /** The worker sends the email (job email.invitation) once this transaction commits. */
  private queueInvitation(tx: Prisma.TransactionClient, organisationId: string, membershipId: string, token: string) {
    return enqueue(tx, [{ type: "email.invitation", organisationId, payload: { membershipId, tokenEnc: sealToken(token) } }]);
  }

  private async findMember(ctx: Ctx, membershipId: string) {
    assertId(membershipId);
    const member = await this.db.client.membership.findFirst({ where: { organisationId: ctx.organisationId, id: membershipId }, include: memberInclude });
    if (!member) throw new NotFoundException();
    return member;
  }

  /** Permissions of a built-in role, or of one of this organisation's custom roles. */
  private async resolveRole(ctx: Ctx, role: MembershipRole, customRoleId: string | null | undefined) {
    if (role !== "CUSTOM") return { permissions: permissionsFor(role), customRoleId: null };
    if (!customRoleId) throw new BadRequestException("Choose which custom role to give");
    const custom = await this.db.client.role.findFirst({ where: { organisationId: ctx.organisationId, id: customRoleId }, select: { id: true, permissions: true } });
    if (!custom) throw new BadRequestException("That custom role does not exist");
    return { permissions: permissionsFor("CUSTOM", custom.permissions), customRoleId: custom.id };
  }

  /** No one can hand out more than they have, and only owners can create owners. */
  private assertCanGrant(ctx: Ctx, role: MembershipRole, permissions: readonly Permission[]) {
    if (ctx.role === "OWNER") return;
    if (role === "OWNER") throw new ForbiddenException("Only an owner can make someone an owner");
    const mine = new Set(ctx.permissions ?? []);
    if (permissions.some((p) => !mine.has(p))) throw new ForbiddenException("You can't give someone permissions you don't have yourself");
  }

  /** Non-owners can only manage members whose access does not exceed their own. */
  private assertCanManage(ctx: Ctx, member: MemberRow) {
    if (ctx.role === "OWNER") return;
    if (member.role === "OWNER") throw new ForbiddenException("Only an owner can change another owner");
    this.assertCanGrant(ctx, member.role, permissionsFor(member.role, member.customRole?.permissions));
  }

  private async assertAnotherOwner(ctx: Ctx, exceptMembershipId: string) {
    const others = await this.db.client.membership.count({ where: { organisationId: ctx.organisationId, role: "OWNER", status: "ACTIVE", id: { not: exceptMembershipId } } });
    if (!others) throw new BadRequestException("The organisation must keep at least one active owner");
  }

  /** Friendly errors for ids that are not in this organisation (the database rejects them anyway). */
  private async checkReferences(organisationId: string, data: { teamCategoryId?: string | null; branchId?: string | null; shiftIds?: string[] }) {
    const [category, branch, shifts] = await Promise.all([
      data.teamCategoryId ? this.db.client.teamCategory.findFirst({ where: { organisationId, id: data.teamCategoryId }, select: { id: true } }) : true,
      data.branchId ? this.db.client.branch.findFirst({ where: { organisationId, id: data.branchId }, select: { id: true } }) : true,
      data.shiftIds?.length ? this.db.client.shift.count({ where: { organisationId, id: { in: data.shiftIds } } }) : 0,
    ]);
    if (!category) throw new BadRequestException("That team category does not exist");
    if (!branch) throw new BadRequestException("That branch does not exist");
    if (data.shiftIds?.length && shifts !== new Set(data.shiftIds).size) throw new BadRequestException("One or more shifts do not exist");
  }
}
