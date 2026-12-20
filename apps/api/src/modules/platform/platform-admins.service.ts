import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@zyva/database";
import { z } from "zod";
import { DatabaseService } from "../core/database.service.js";
import { parse } from "../core/validation.js";
import { adminEmailDomain, assertAdminEmail, isAdminEmail, isPlatformPermission, PLATFORM_PERMISSION_KEYS, PLATFORM_PERMISSIONS } from "./platform-access.js";
import { recordPlatformAudit, type PlatformActor } from "./platform-audit.js";

type Tx = Prisma.TransactionClient;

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
  await tx.tenantAccessGrant.updateMany({ where: { userId, endedAt: null }, data: { endedAt: new Date() } });
}

const AdminCreate = z.object({
  email: z.email().transform((value) => value.trim().toLowerCase()),
  superAdmin: z.boolean().default(false),
  roleId: z.uuid().nullable().optional(),
});
const AdminUpdate = z.object({
  superAdmin: z.boolean().optional(),
  roleId: z.uuid().nullable().optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
});
const RoleInput = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(240).nullable().optional(),
  permissions: z.array(z.string()).max(PLATFORM_PERMISSION_KEYS.length).refine((keys) => keys.every(isPlatformPermission), "Unknown permission"),
});

const assertId = (id: string) => { if (!z.uuid().safeParse(id).success) throw new NotFoundException(); };

/** Platform admins and platform roles. Every route here is for super admins only (PlatformGuard). */
@Injectable()
export class PlatformAdminsService {
  constructor(private readonly db: DatabaseService) {}

  async overview() {
    const [admins, roles] = await Promise.all([
      this.db.client.platformAdmin.findMany({
        orderBy: [{ superAdmin: "desc" }, { createdAt: "asc" }],
        include: { role: { select: { id: true, name: true } }, user: { select: { id: true, email: true, fullName: true, mfaEnabledAt: true, emailVerifiedAt: true, disabledAt: true, deletedAt: true } } },
      }),
      this.db.client.platformRole.findMany({ orderBy: { name: "asc" }, include: { _count: { select: { admins: true } } } }),
    ]);
    return {
      domain: adminEmailDomain(),
      admins: admins.map(({ user, ...admin }) => ({
        id: admin.id, userId: user.id, email: user.email, fullName: user.fullName, superAdmin: admin.superAdmin, status: admin.status,
        role: admin.role, createdAt: admin.createdAt, mfaEnabled: Boolean(user.mfaEnabledAt),
        // Why an admin record does not currently give access (shown next to the name).
        blockedBy: user.deletedAt ? "account deleted" : user.disabledAt ? "account suspended" : !user.emailVerifiedAt ? "email not verified"
          : !isAdminEmail(user.email) ? "email not on the admin domain" : null,
      })),
      roles: roles.map(({ _count, ...role }) => ({ ...role, adminCount: _count.admins })),
      permissionCatalog: PLATFORM_PERMISSION_KEYS.map((key) => ({ key, ...PLATFORM_PERMISSIONS[key] })),
    };
  }

  async create(actor: PlatformActor, input: unknown) {
    const data = parse(AdminCreate, input);
    assertAdminEmail(data.email);
    const user = await this.db.client.user.findUnique({ where: { emailNormalized: data.email }, include: { platformAdmin: { select: { id: true } } } });
    if (!user) throw new BadRequestException("No account uses this email. Ask the person to sign up or accept an invitation first, then add them here.");
    if (!user.emailVerifiedAt) throw new BadRequestException("This account has not verified its email yet");
    if (user.disabledAt || user.deletedAt) throw new BadRequestException("This account is suspended or deleted");
    if (user.platformAdmin) throw new ConflictException("This person is already a platform admin");
    if (data.roleId) await this.findRole(data.roleId);
    if (!data.superAdmin && !data.roleId) throw new BadRequestException("Choose a role, or make them a super admin");
    return this.db.client.$transaction(async (tx) => {
      const admin = await tx.platformAdmin.create({ data: { userId: user.id, superAdmin: data.superAdmin, roleId: data.superAdmin ? null : data.roleId ?? null, createdById: actor.userId } });
      await recordPlatformAudit(actor, { action: "platform.admin_added", targetType: "PlatformAdmin", targetId: admin.id, metadata: { userId: user.id, superAdmin: data.superAdmin, roleId: data.roleId ?? null } }, tx);
      return { id: admin.id };
    });
  }

  async update(actor: PlatformActor, id: string, input: unknown) {
    assertId(id);
    const data = parse(AdminUpdate, input);
    const admin = await this.db.client.platformAdmin.findUnique({ where: { id } });
    if (!admin) throw new NotFoundException();
    if (data.roleId) await this.findRole(data.roleId);
    const superAdmin = data.superAdmin ?? admin.superAdmin;
    const roleId = superAdmin ? null : data.roleId !== undefined ? data.roleId : admin.roleId;
    if (!superAdmin && !roleId) throw new BadRequestException("Choose a role for an admin who is not a super admin");
    return this.db.client.$transaction(async (tx) => {
      if (data.superAdmin === false || data.status === "SUSPENDED") await assertSuperAdminRemains(tx, admin.userId);
      await tx.platformAdmin.update({ where: { id }, data: { superAdmin, roleId, ...(data.status ? { status: data.status } : {}) } });
      // Fewer rights take effect at once: sessions end, and organisation access is withdrawn.
      if (data.status === "SUSPENDED" || (admin.superAdmin && !superAdmin)) await endPlatformAccess(tx, admin.userId);
      await recordPlatformAudit(actor, { action: data.status === "SUSPENDED" ? "platform.admin_suspended" : data.superAdmin === true && !admin.superAdmin ? "platform.admin_promoted" : data.superAdmin === false && admin.superAdmin ? "platform.admin_demoted" : "platform.admin_updated",
        targetType: "PlatformAdmin", targetId: id, metadata: { userId: admin.userId, superAdmin, roleId, status: data.status ?? admin.status } }, tx);
      return { id };
    });
  }

  async remove(actor: PlatformActor, id: string) {
    assertId(id);
    const admin = await this.db.client.platformAdmin.findUnique({ where: { id } });
    if (!admin) throw new NotFoundException();
    if (admin.userId === actor.userId) throw new ForbiddenException("You cannot remove yourself. Ask another super admin.");
    await this.db.client.$transaction(async (tx) => {
      await assertSuperAdminRemains(tx, admin.userId);
      await tx.platformAdmin.delete({ where: { id } });
      await endPlatformAccess(tx, admin.userId);
      await recordPlatformAudit(actor, { action: "platform.admin_removed", targetType: "PlatformAdmin", targetId: id, metadata: { userId: admin.userId, wasSuperAdmin: admin.superAdmin } }, tx);
    });
  }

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
      await tx.platformRole.delete({ where: { id } });
      await recordPlatformAudit(actor, { action: "platform.role_deleted", targetType: "PlatformRole", targetId: id, metadata: { name: role.name } }, tx);
    });
  }

  private async findRole(id: string) {
    assertId(id);
    const role = await this.db.client.platformRole.findUnique({ where: { id } });
    if (!role) throw new BadRequestException("That role does not exist");
    return role;
  }
}
