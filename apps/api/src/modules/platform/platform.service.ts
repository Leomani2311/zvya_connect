import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { pingDatabase, rowLevelSecurityProblems, type Prisma } from "@zyva/database";
import { z } from "zod";
import { AuthService, REGISTRATION_OPEN_KEY } from "../auth/auth.service.js";
import { EmailService } from "../auth/email.service.js";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { createOrganisationDefaults } from "../core/defaults.js";
import { FEATURE_DEFAULTS_KEY, organisationFeatures, FEATURE_KEYS, FEATURES, featureDefaults, forgetFeatureDefaults, isFeatureKey, toFeaturePartial } from "../core/features.js";
import { countCustomers, countUsers } from "../core/limits.js";
import { hashPassword } from "../core/password.js";
import { newToken } from "../core/tokens.js";
import { parse } from "../core/validation.js";
import { enqueue, sealToken } from "../jobs/jobs.js";
import { adminEmailDomain, idleMinutes, platformAccessFor, sessionHours, type PlatformPermission } from "./platform-access.js";
import { assertSuperAdminRemains, endPlatformAccess } from "./platform-admins.service.js";
import { entitlementsFor } from "../core/entitlements.js";
import { sellablePlanWhere, TRIAL_DAYS, TRIAL_PLAN_KEY, trialPlan } from "../core/subscription-lifecycle.js";
import { recordPlatformAudit, type PlatformActor } from "./platform-audit.js";

/** The acting admin: who, from where, and what they may do (organisationIds null: every organisation). */
export type Admin = PlatformActor & { userId: string; superAdmin: boolean; permissions: PlatformPermission[]; organisationIds: string[] | null };

// ---------- Organisation scope (admins limited to some organisations) ----------
// Outside the scope an organisation or user does not exist for that admin (404, not 403), and
// lists only return what is inside it. Platform admins' own accounts are never in a scope.
const tenantScope = (actor: Admin): Prisma.OrganisationWhereInput => actor.organisationIds ? { id: { in: actor.organisationIds } } : {};
const userScope = (actor: Admin): Prisma.UserWhereInput => actor.organisationIds
  ? { platformAdmin: { is: null }, memberships: { some: { organisationId: { in: actor.organisationIds } } } } : {};
function assertTenantInScope(actor: Admin, organisationId: string) {
  if (actor.organisationIds && !actor.organisationIds.includes(organisationId)) throw new NotFoundException();
}

const PAGE = 25;
const INVITE_DAYS = 7;
const lower = (value: string) => value.trim().toLowerCase();
const assertId = (id: string) => { if (!z.uuid().safeParse(id).success) throw new NotFoundException(); };
const pageOf = <T extends { id: string }>(rows: T[], take: number) => ({ data: rows.slice(0, take), nextCursor: rows.length > take ? rows[take - 1]!.id : null });
const cursorArgs = (cursor?: string): { cursor?: { id: string }; skip?: number } => cursor && z.uuid().safeParse(cursor).success ? { cursor: { id: cursor }, skip: 1 } : {};
const monthStart = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)); };

const TenantCreate = z.object({
  name: z.string().trim().min(2).max(180),
  ownerName: z.string().trim().min(1).max(180),
  ownerEmail: z.email().transform(lower),
  planId: z.uuid().nullable().optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});
const TenantUpdate = z.object({
  name: z.string().trim().min(2).max(180).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  industry: z.string().trim().max(80).nullable().optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).optional(),
  planId: z.uuid().nullable().optional(),
  /** true / false switches a feature for this organisation; null returns it to the platform default. */
  features: z.record(z.string(), z.boolean().nullable()).refine((value) => Object.keys(value).every(isFeatureKey), "Unknown feature").optional(),
  /** A platform admin who may see this organisation; null: nobody. */
  supportOwnerUserId: z.uuid().nullable().optional(),
  /** Required when the status changes (kept in the status history). */
  reason: z.string().trim().max(500).optional(),
});
/** Organisation list filters (also used by the CSV export). Unknown values are ignored. */
const TenantFilter = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED", "DELETED"]).optional().catch(undefined),
  q: z.string().trim().max(100).optional().catch(undefined),
  /** A plan id, or "none" for organisations without a plan. */
  plan: z.union([z.literal("none"), z.uuid()]).optional().catch(undefined),
  industry: z.string().trim().max(80).optional().catch(undefined),
  /** "me", "none" (unassigned) or an admin's user id. */
  support: z.union([z.literal("me"), z.literal("none"), z.uuid()]).optional().catch(undefined),
  createdFrom: z.coerce.date().optional().catch(undefined),
  createdTo: z.coerce.date().optional().catch(undefined),
  sort: z.enum(["newest", "oldest", "name", "members"]).default("newest").catch("newest"),
});
export type TenantFilters = z.infer<typeof TenantFilter>;

export function tenantWhere(actor: Admin, query: Record<string, string | undefined>): { filters: TenantFilters; where: Prisma.OrganisationWhereInput; orderBy: Prisma.OrganisationOrderByWithRelationInput[] } {
  const filters = TenantFilter.parse(query);
  const where: Prisma.OrganisationWhereInput = {
    ...tenantScope(actor),
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.q ? { name: { contains: filters.q, mode: "insensitive" } } : {}),
    ...(filters.plan ? { planId: filters.plan === "none" ? null : filters.plan } : {}),
    ...(filters.industry ? { industry: { equals: filters.industry, mode: "insensitive" } } : {}),
    ...(filters.support ? { supportOwnerUserId: filters.support === "none" ? null : filters.support === "me" ? actor.userId : filters.support } : {}),
    ...(filters.createdFrom || filters.createdTo ? { createdAt: { ...(filters.createdFrom ? { gte: filters.createdFrom } : {}), ...(filters.createdTo ? { lt: new Date(filters.createdTo.getTime() + 86_400_000) } : {}) } } : {}),
  };
  const orderBy: Prisma.OrganisationOrderByWithRelationInput[] = filters.sort === "oldest" ? [{ createdAt: "asc" }, { id: "asc" }]
    : filters.sort === "name" ? [{ name: "asc" }, { id: "asc" }]
    : filters.sort === "members" ? [{ memberships: { _count: "desc" } }, { id: "desc" }]
    : [{ createdAt: "desc" }, { id: "desc" }];
  return { filters, where, orderBy };
}

/** Columns the organisation list (and export) shows. */
export const TENANT_ROW = {
  id: true, name: true, status: true, industry: true, createdAt: true,
  plan: { select: { id: true, name: true, priceMonthlyPaise: true } },
  supportOwner: { select: { id: true, fullName: true } },
  _count: { select: { memberships: { where: { status: "ACTIVE" as const } }, customers: { where: { deletedAt: null, mergedIntoId: null } } } },
  memberships: { where: { role: "OWNER" as const, status: { in: ["ACTIVE" as const, "INVITED" as const] } }, take: 1, orderBy: { createdAt: "asc" as const }, select: { status: true, user: { select: { fullName: true, email: true } } } },
} satisfies Prisma.OrganisationSelect;

const EnterTenant = z.object({
  reason: z.string().trim().min(10, "Say why you need access (at least 10 characters), e.g. the support ticket").max(500),
  minutes: z.number().int().min(5).max(60).default(30),
});
const PlanInput = z.object({
  code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "Use 2-40 lowercase letters, digits and hyphens"),
  name: z.string().trim().min(2).max(80),
  priceMonthlyPaise: z.number().int().min(0).max(1_000_000_000),
  maxUsers: z.number().int().min(1).max(100_000).nullable(),
  maxCustomers: z.number().int().min(1).max(100_000_000).nullable(),
  active: z.boolean().default(true),
});
const SettingsInput = z.object({
  featureDefaults: z.record(z.string(), z.boolean()).refine((value) => Object.keys(value).every(isFeatureKey), "Unknown feature").optional(),
  registrationOpen: z.boolean().optional(),
  /** The plan new organisations trial for 30 days; null: no trials. Must be sellable. */
  trialPlanItemId: z.uuid().nullable().optional(),
});
const UserAction = z.enum(["suspend", "reactivate", "delete", "restore", "logout", "unlock", "password-reset"]);

@Injectable()
export class PlatformService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly auth: AuthService,
  ) {}

  // ---------- Dashboard and health ----------

  async dashboard(actor: Admin) {
    if (actor.organisationIds) return this.scopedDashboard(actor);
    const now = new Date();
    const day = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const month = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const db = this.db.client;
    const [byStatus, newTenants, users, suspendedUsers, lockedUsers, sessions, activeUsers, failedLogins, logins24h, planned, recent, newest, jobs] = await Promise.all([
      db.organisation.groupBy({ by: ["status"], _count: { _all: true } }),
      db.organisation.count({ where: { createdAt: { gte: month } } }),
      db.user.count({ where: { deletedAt: null } }),
      db.user.count({ where: { deletedAt: null, disabledAt: { not: null } } }),
      db.user.count({ where: { authLockedUntil: { gt: now } } }),
      db.session.count({ where: { expiresAt: { gt: now }, platform: false } }),
      db.loginEvent.groupBy({ by: ["userId"], where: { success: true, createdAt: { gte: month }, userId: { not: null } } }),
      db.loginEvent.count({ where: { success: false, createdAt: { gte: day } } }),
      db.loginEvent.count({ where: { success: true, createdAt: { gte: day } } }),
      db.organisation.findMany({ where: { status: "ACTIVE", planId: { not: null } }, select: { plan: { select: { priceMonthlyPaise: true } } } }),
      db.platformAuditLog.findMany({ orderBy: { createdAt: "desc" }, take: 8 }),
      db.organisation.findMany({ orderBy: { createdAt: "desc" }, take: 5, select: { id: true, name: true, status: true, createdAt: true, plan: { select: { name: true } } } }),
      this.jobStats(),
    ]);
    const tenants = Object.fromEntries(byStatus.map((row) => [row.status, row._count._all])) as Record<string, number>;
    const alerts: Array<{ level: "warning" | "danger"; message: string }> = [];
    if (jobs.stuckMinutes !== null && jobs.stuckMinutes >= 2) alerts.push({ level: "danger", message: `Background jobs have waited ${jobs.stuckMinutes} minutes to be published: is the worker running?` });
    if (jobs.failing) alerts.push({ level: "warning", message: `${jobs.failing} background job${jobs.failing === 1 ? " is" : "s are"} failing and being retried` });
    if (failedLogins >= 25) alerts.push({ level: "warning", message: `${failedLogins} failed sign-ins in the last 24 hours` });
    if (lockedUsers) alerts.push({ level: "warning", message: `${lockedUsers} account${lockedUsers === 1 ? " is" : "s are"} locked after failed sign-ins` });
    return {
      tenants: { total: Object.values(tenants).reduce((a, b) => a + b, 0), active: tenants.ACTIVE ?? 0, suspended: tenants.SUSPENDED ?? 0, newLast30Days: newTenants },
      users: { total: users, suspended: suspendedUsers, locked: lockedUsers, activeLast30Days: activeUsers.length },
      sessions: { active: sessions },
      signIns: { last24Hours: logins24h, failedLast24Hours: failedLogins },
      // List price of active organisations' plans; no invoicing yet, so this is not collected revenue.
      revenue: { monthlyListPricePaise: planned.reduce((sum, o) => sum + (o.plan?.priceMonthlyPaise ?? 0), 0), payingOrganisations: planned.filter((o) => (o.plan?.priceMonthlyPaise ?? 0) > 0).length },
      jobs,
      alerts,
      recentActivity: await this.withActors(recent),
      newestOrganisations: newest,
    };
  }

  /**
   * The overview for an admin limited to some organisations: their organisations and members only.
   * Platform-wide figures (revenue, sign-ins, jobs, admin activity) are left out (null).
   */
  private async scopedDashboard(actor: Admin) {
    const now = new Date();
    const month = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const db = this.db.client;
    const people = { ...userScope(actor), deletedAt: null };
    const [byStatus, newTenants, users, suspendedUsers, lockedUsers, newest] = await Promise.all([
      db.organisation.groupBy({ by: ["status"], where: tenantScope(actor), _count: { _all: true } }),
      db.organisation.count({ where: { ...tenantScope(actor), createdAt: { gte: month } } }),
      db.user.count({ where: people }),
      db.user.count({ where: { ...people, disabledAt: { not: null } } }),
      db.user.count({ where: { ...people, authLockedUntil: { gt: now } } }),
      db.organisation.findMany({ where: tenantScope(actor), orderBy: { createdAt: "desc" }, take: 5, select: { id: true, name: true, status: true, createdAt: true, plan: { select: { name: true } } } }),
    ]);
    const tenants = Object.fromEntries(byStatus.map((row) => [row.status, row._count._all])) as Record<string, number>;
    return {
      scoped: true,
      tenants: { total: Object.values(tenants).reduce((a, b) => a + b, 0), active: tenants.ACTIVE ?? 0, suspended: tenants.SUSPENDED ?? 0, newLast30Days: newTenants },
      users: { total: users, suspended: suspendedUsers, locked: lockedUsers, activeLast30Days: null },
      sessions: null, signIns: null, revenue: null, jobs: null, alerts: [], recentActivity: [],
      newestOrganisations: newest,
    };
  }

  async health() {
    const started = Date.now();
    const database = await pingDatabase();
    const latencyMs = Date.now() - started;
    const [security, jobs] = await Promise.all([
      database ? rowLevelSecurityProblems({ strict: process.env.NODE_ENV === "production" }).catch((e: Error) => [`Check failed: ${e.message}`]) : Promise.resolve(["Database unreachable"]),
      database ? this.jobStats() : Promise.resolve(null),
    ]);
    const memory = process.memoryUsage();
    return {
      status: database && !security.length && !(jobs?.stuckMinutes && jobs.stuckMinutes >= 2) ? "ok" : "degraded",
      checkedAt: new Date(),
      database: { reachable: database, latencyMs },
      security: { problems: security },
      jobs,
      process: { uptimeSeconds: Math.round(process.uptime()), rssMb: Math.round(memory.rss / 1048576), heapUsedMb: Math.round(memory.heapUsed / 1048576), node: process.version, environment: process.env.NODE_ENV ?? "development" },
      adminConsole: { emailDomain: adminEmailDomain(), ipAllowList: Boolean(process.env.PLATFORM_ADMIN_IP_ALLOWLIST?.trim()), idleMinutes: idleMinutes(), sessionHours: sessionHours() },
    };
  }

  private async jobStats() {
    const db = this.db.client;
    const [pending, unpublished, failing, oldest, completedDay] = await Promise.all([
      db.outboxJob.count({ where: { completedAt: null } }),
      db.outboxJob.count({ where: { publishedAt: null, completedAt: null } }),
      db.outboxJob.count({ where: { completedAt: null, attempts: { gt: 0 } } }),
      db.outboxJob.findFirst({ where: { publishedAt: null, completedAt: null }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
      db.outboxJob.count({ where: { completedAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } } }),
    ]);
    return { pending, unpublished, failing, completedLast24Hours: completedDay, stuckMinutes: oldest ? Math.floor((Date.now() - oldest.createdAt.getTime()) / 60_000) : null };
  }

  // ---------- Organisations ----------

  async listTenants(actor: Admin, query: Record<string, string | undefined>) {
    const { where, orderBy } = tenantWhere(actor, query);
    const rows = await this.db.client.organisation.findMany({ where, orderBy, take: PAGE + 1, ...cursorArgs(query.cursor), select: TENANT_ROW });
    return pageOf(rows.map(({ _count, memberships, ...o }) => ({ ...o, members: _count.memberships, customers: _count.customers, owner: memberships[0] ? { ...memberships[0].user, status: memberships[0].status } : null })), PAGE);
  }

  /** Values for the list filters: plans, industries in use, and admins who own support for something. */
  async tenantFilterOptions(actor: Admin) {
    const [plans, industries, owners] = await Promise.all([
      this.db.client.plan.findMany({ orderBy: [{ active: "desc" }, { priceMonthlyPaise: "asc" }], select: { id: true, name: true, active: true } }),
      this.db.client.organisation.findMany({ where: { ...tenantScope(actor), industry: { not: null } }, distinct: ["industry"], select: { industry: true }, orderBy: { industry: "asc" }, take: 100 }),
      this.db.client.user.findMany({ where: { platformAdmin: { status: "ACTIVE" } }, select: { id: true, fullName: true }, orderBy: { fullName: "asc" }, take: 200 }),
    ]);
    return { plans, industries: industries.map((i) => i.industry!), supportOwners: owners };
  }

  async tenant(actor: Admin, id: string) {
    assertId(id);
    assertTenantInScope(actor, id);
    const db = this.db.client;
    const organisation = await db.organisation.findUnique({ where: { id }, include: { plan: true, supportOwner: { select: { id: true, fullName: true, email: true } }, _count: { select: { branches: true } } } });
    if (!organisation) throw new NotFoundException();
    const [members, users, customers, openLeads, messages, grants, activity, statusHistory, notes, modules, entitlements, limitOverrides] = await Promise.all([
      db.membership.findMany({ where: { organisationId: id }, orderBy: { createdAt: "asc" }, take: 200, select: { id: true, role: true, status: true, createdAt: true, user: { select: { id: true, fullName: true, email: true, disabledAt: true, deletedAt: true } } } }),
      countUsers(db, id), countCustomers(db, id),
      db.lead.count({ where: { organisationId: id, status: "OPEN", deletedAt: null } }),
      db.message.count({ where: { organisationId: id, direction: "OUTBOUND", createdAt: { gte: monthStart() } } }),
      db.tenantAccessGrant.findMany({ where: { organisationId: id }, orderBy: { createdAt: "desc" }, take: 20, include: { user: { select: { fullName: true, email: true } } } }),
      db.auditLog.findMany({ where: { organisationId: id }, orderBy: { createdAt: "desc" }, take: 25, include: { actor: { select: { fullName: true, email: true } } } }),
      db.organisationStatusChange.findMany({ where: { organisationId: id }, orderBy: { createdAt: "desc" }, take: 20 }),
      db.organisationNote.findMany({ where: { organisationId: id }, orderBy: [{ pinned: "desc" }, { createdAt: "desc" }], take: 50 }),
      db.organisationModule.findMany({ where: { organisationId: id }, select: { moduleKey: true, status: true, module: { select: { name: true, category: true } } }, orderBy: { moduleKey: "asc" } }),
      entitlementsFor(id),
      db.organisationLimitOverride.findMany({ where: { organisationId: id }, orderBy: { createdAt: "desc" }, take: 30 }),
    ]);
    const people = await this.namesOf([...statusHistory.map((c) => c.actorUserId), ...notes.map((n) => n.authorUserId), ...limitOverrides.flatMap((o) => [o.createdByUserId, o.revokedByUserId])]);
    const { featureOverrides, _count, ...details } = organisation;
    return {
      ...details, branches: _count.branches,
      features: { effective: await organisationFeatures(id, featureOverrides), overrides: toFeaturePartial(featureOverrides), defaults: await featureDefaults() },
      usage: { users, customers, openLeads, messagesThisMonth: messages },
      // What the organisation pays for, so far: the plan's list price and limits. Subscriptions,
      // invoices and payments arrive with Billing; until then billing is "not set up".
      subscription: {
        plan: organisation.plan ? { id: organisation.plan.id, name: organisation.plan.name, active: organisation.plan.active } : null,
        listPriceMonthlyPaise: organisation.plan?.priceMonthlyPaise ?? 0,
        limits: { users: { used: users, max: entitlements!.limits.users.max }, customers: { used: customers, max: entitlements!.limits.customers.max } },
        billing: "not_set_up" as const,
      },
      // Every feature and limit with the layer that decided it (the same rules the server enforces).
      entitlements: { subscription: entitlements!.subscription, features: entitlements!.features, limits: entitlements!.limits, usage: { users, customers } },
      limitOverrides: limitOverrides.map((o) => {
        const now = new Date();
        return {
          id: o.id, limitKey: o.limitKey, extra: o.extra, reason: o.reason, expiresAt: o.expiresAt, createdAt: o.createdAt,
          createdBy: o.createdByUserId ? people.get(o.createdByUserId) ?? null : null,
          revokedAt: o.revokedAt, revokeReason: o.revokeReason, revokedBy: o.revokedByUserId ? people.get(o.revokedByUserId) ?? null : null,
          state: o.revokedAt ? "revoked" : o.expiresAt && o.expiresAt <= now ? "expired" : "active",
        };
      }),
      modules: modules.map((m) => ({ key: m.moduleKey, name: m.module.name, category: m.module.category, status: m.status })),
      statusHistory: statusHistory.map((c) => ({ id: c.id, from: c.fromStatus, to: c.toStatus, reason: c.reason, createdAt: c.createdAt, actor: c.actorUserId ? people.get(c.actorUserId) ?? null : null })),
      notes: notes.map((n) => ({ id: n.id, body: n.body, pinned: n.pinned, createdAt: n.createdAt, updatedAt: n.updatedAt, authorUserId: n.authorUserId, author: n.authorUserId ? people.get(n.authorUserId) ?? null : null })),
      members: members.map(({ user, ...m }) => ({ ...m, userId: user.id, fullName: user.fullName, email: user.email, accountStatus: user.deletedAt ? "deleted" : user.disabledAt ? "suspended" : "active" })),
      accessGrants: grants.map((g) => ({ id: g.id, admin: g.user, reason: g.reason, createdAt: g.createdAt, expiresAt: g.expiresAt, endedAt: g.endedAt, live: !g.endedAt && g.expiresAt > new Date() })),
      recentActivity: activity.map((a) => ({ id: a.id, action: a.action, objectType: a.objectType, createdAt: a.createdAt, actor: a.actor, metadata: a.metadata })),
    };
  }

  /** New organisation with default pipeline and branch; the owner gets an invitation (new or existing account). */
  async createTenant(actor: Admin, input: unknown) {
    if (actor.organisationIds) throw new ForbiddenException("Admins limited to some organisations cannot create organisations");
    const data = parse(TenantCreate, input);
    if (data.planId) await this.findPlan(data.planId, true);
    const existing = await this.db.client.user.findUnique({ where: { emailNormalized: data.ownerEmail } });
    if (existing?.disabledAt || existing?.deletedAt) throw new BadRequestException("The owner's account is suspended or deleted");
    const development = process.env.NODE_ENV === "development" && !this.email.isConfigured();
    if (!development) this.email.assertConfigured();
    const placeholderHash = existing ? null : await hashPassword(newToken().token);
    const { token, tokenHash } = newToken();
    const created = await this.db.client.$transaction(async (tx) => {
      const organisation = await tx.organisation.create({ data: { name: data.name, ...(data.timezone ? { timezone: data.timezone } : {}), planId: data.planId ?? null } });
      await tx.branch.create({ data: { organisationId: organisation.id, name: "Main branch" } });
      await createOrganisationDefaults(tx, organisation.id);
      const user = existing ?? await tx.user.create({ data: { email: data.ownerEmail, emailNormalized: data.ownerEmail, fullName: data.ownerName, passwordHash: placeholderHash! } });
      const membership = await tx.membership.create({ data: {
        organisationId: organisation.id, userId: user.id, role: "OWNER", status: "INVITED",
        inviteTokenHash: tokenHash, inviteExpiresAt: new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000), invitedById: actor.userId, inviteCreatedUser: !existing,
      } });
      await this.audit.record({ organisationId: organisation.id, userId: actor.userId }, { action: "platform.organisation_created", objectType: "Organisation", objectId: organisation.id, metadata: { planId: data.planId ?? null } }, tx);
      await recordPlatformAudit(actor, { action: "platform.organisation_created", targetType: "Organisation", targetId: organisation.id, tenantId: organisation.id, metadata: { ownerUserId: user.id, planId: data.planId ?? null } }, tx);
      if (!development) await enqueue(tx, [{ type: "email.invitation", organisationId: organisation.id, payload: { membershipId: membership.id, tokenEnc: sealToken(token) } }]);
      return organisation;
    });
    return { id: created.id, ...(development ? { inviteSent: false, inviteUrl: EmailService.invitationUrl(token) } : { inviteSent: true }) };
  }

  async updateTenant(actor: Admin, id: string, input: unknown) {
    assertId(id);
    assertTenantInScope(actor, id);
    const data = parse(TenantUpdate, input);
    const organisation = await this.db.client.organisation.findUnique({ where: { id } });
    if (!organisation) throw new NotFoundException();
    if (organisation.status === "DELETED") throw new BadRequestException("This organisation has been deleted");
    if (data.planId) await this.findPlan(data.planId, data.planId !== organisation.planId);
    const statusChanges = data.status !== undefined && data.status !== organisation.status;
    if (statusChanges && (data.reason?.length ?? 0) < 5) throw new BadRequestException("Give a reason for the status change (at least 5 characters). It is kept in the status history.");
    if (data.supportOwnerUserId) await this.assertSupportOwner(data.supportOwnerUserId, id);
    let featureOverrides: Prisma.InputJsonValue | undefined;
    if (data.features) {
      const merged: Record<string, boolean> = { ...toFeaturePartial(organisation.featureOverrides) };
      for (const [key, on] of Object.entries(data.features)) { if (on === null) delete merged[key]; else merged[key] = on; }
      featureOverrides = merged;
    }
    const { features, reason, ...fields } = data;
    const changed = [...Object.keys(fields).filter((k) => fields[k as keyof typeof fields] !== undefined), ...(features ? ["features"] : [])];
    if (!changed.length) return this.tenant(actor, id);
    const action = data.status && data.status !== organisation.status ? (data.status === "SUSPENDED" ? "platform.organisation_suspended" : "platform.organisation_reactivated") : "platform.organisation_updated";
    await this.db.client.$transaction(async (tx) => {
      await tx.organisation.update({ where: { id }, data: { ...fields, ...(featureOverrides !== undefined ? { featureOverrides } : {}) } });
      if (statusChanges) await tx.organisationStatusChange.create({ data: { organisationId: id, fromStatus: organisation.status, toStatus: data.status!, reason: data.reason!, actorUserId: actor.userId } });
      const metadata = { fields: changed, ...(features ? { features } : {}), ...(reason ? { reason } : {}) };
      await this.audit.record({ organisationId: id, userId: actor.userId }, { action, objectType: "Organisation", objectId: id, metadata }, tx);
      await recordPlatformAudit(actor, { action, targetType: "Organisation", targetId: id, tenantId: id, metadata }, tx);
    });
    return this.tenant(actor, id);
  }

  /**
   * Opens a workspace session for the admin in this organisation, for a limited time, with the
   * permissions of an Admin. The organisation sees the access and everything done with it in its
   * own audit log.
   */
  async enterTenant(actor: Admin, id: string, input: unknown) {
    assertId(id);
    assertTenantInScope(actor, id);
    const data = parse(EnterTenant, input);
    const organisation = await this.db.client.organisation.findUnique({ where: { id }, select: { status: true, name: true } });
    if (!organisation) throw new NotFoundException();
    if (organisation.status !== "ACTIVE") throw new BadRequestException("Only an active organisation can be opened. Reactivate it first.");
    const expiresAt = new Date(Date.now() + data.minutes * 60 * 1000);
    const { token, tokenHash } = newToken();
    const grant = await this.db.client.$transaction(async (tx) => {
      // One live access per admin: switching into another organisation ends the previous one.
      await tx.session.deleteMany({ where: { userId: actor.userId, accessGrantId: { not: null } } });
      await tx.tenantAccessGrant.updateMany({ where: { userId: actor.userId, endedAt: null }, data: { endedAt: new Date() } });
      const created = await tx.tenantAccessGrant.create({ data: { organisationId: id, userId: actor.userId, reason: data.reason, expiresAt } });
      await tx.session.create({ data: { userId: actor.userId, tokenHash, expiresAt, accessGrantId: created.id, lastSeenAt: new Date(), ipAddress: actor.ip ?? null, userAgent: actor.userAgent?.slice(0, 300) ?? null } });
      const metadata = { reason: data.reason, minutes: data.minutes, grantId: created.id };
      await this.audit.record({ organisationId: id, userId: actor.userId }, { action: "platform.access_started", objectType: "Organisation", objectId: id, metadata }, tx);
      await recordPlatformAudit(actor, { action: "platform.access_started", targetType: "Organisation", targetId: id, tenantId: id, metadata }, tx);
      return created;
    });
    return { token, grantId: grant.id, organisationId: id, organisationName: organisation.name, expiresAt };
  }

  async endAccess(actor: Admin, organisationId: string, grantId: string) {
    assertId(organisationId); assertId(grantId);
    assertTenantInScope(actor, organisationId);
    const grant = await this.db.client.tenantAccessGrant.findFirst({ where: { id: grantId, organisationId } });
    if (!grant) throw new NotFoundException();
    if (grant.userId !== actor.userId && !actor.superAdmin && !actor.permissions.includes("tenants.manage")) throw new ForbiddenException("You can only end your own access");
    await this.db.client.$transaction(async (tx) => {
      await tx.session.deleteMany({ where: { accessGrantId: grantId } });
      const ended = await tx.tenantAccessGrant.updateMany({ where: { id: grantId, endedAt: null }, data: { endedAt: new Date() } });
      if (!ended.count) return;
      await this.audit.record({ organisationId, userId: actor.userId }, { action: "platform.access_ended", objectType: "Organisation", objectId: organisationId, metadata: { grantId } }, tx);
      await recordPlatformAudit(actor, { action: "platform.access_ended", targetType: "Organisation", targetId: organisationId, tenantId: organisationId, metadata: { grantId, adminUserId: grant.userId } }, tx);
    });
    return { ended: true };
  }

  // ---------- Users ----------

  async listUsers(actor: Admin, query: Record<string, string | undefined>) {
    const q = query.q?.trim().slice(0, 100);
    const now = new Date();
    const filter: Prisma.UserWhereInput =
      query.status === "suspended" ? { deletedAt: null, disabledAt: { not: null } }
      : query.status === "deleted" ? { deletedAt: { not: null } }
      : query.status === "locked" ? { authLockedUntil: { gt: now } }
      : query.status === "admins" ? { platformAdmin: { isNot: null } }
      : query.status === "all" ? {}
      : { deletedAt: null, disabledAt: null };
    const rows = await this.db.client.user.findMany({
      where: { AND: [filter, userScope(actor)], ...(q ? { OR: [{ emailNormalized: { contains: q.toLowerCase() } }, { fullName: { contains: q, mode: "insensitive" } }] } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: PAGE + 1, ...cursorArgs(query.cursor),
      select: {
        id: true, email: true, fullName: true, createdAt: true, emailVerifiedAt: true, disabledAt: true, deletedAt: true, authLockedUntil: true, mfaEnabledAt: true,
        platformAdmin: { select: { superAdmin: true, status: true } },
        _count: { select: { memberships: { where: { status: "ACTIVE" } } } },
      },
    });
    return pageOf(rows.map(({ _count, mfaEnabledAt, authLockedUntil, ...u }) => ({ ...u, organisations: _count.memberships, mfaEnabled: Boolean(mfaEnabledAt), locked: Boolean(authLockedUntil && authLockedUntil > now) })), PAGE);
  }

  async user(actor: Admin, id: string) {
    assertId(id);
    const db = this.db.client;
    const user = await db.user.findFirst({
      where: { id, ...userScope(actor) },
      select: {
        id: true, email: true, fullName: true, createdAt: true, emailVerifiedAt: true, disabledAt: true, deletedAt: true, authLockedUntil: true, failedAuthCount: true, mfaEnabledAt: true,
        platformAdmin: { select: { id: true, superAdmin: true, status: true, role: { select: { name: true } } } },
        // A limited admin sees only memberships in their organisations.
        memberships: { where: actor.organisationIds ? { organisationId: { in: actor.organisationIds } } : {}, orderBy: { createdAt: "asc" }, select: { id: true, role: true, status: true, createdAt: true, organisation: { select: { id: true, name: true, status: true } } } },
      },
    });
    if (!user) throw new NotFoundException();
    const [sessions, logins] = await Promise.all([
      db.session.findMany({ where: { userId: id, expiresAt: { gt: new Date() } }, orderBy: { createdAt: "desc" }, select: { id: true, createdAt: true, lastSeenAt: true, expiresAt: true, userAgent: true, ipAddress: true, platform: true, accessGrantId: true } }),
      db.loginEvent.findMany({ where: { userId: id }, orderBy: { createdAt: "desc" }, take: 25 }),
    ]);
    const { mfaEnabledAt, ...rest } = user;
    return { ...rest, mfaEnabled: Boolean(mfaEnabledAt), sessions, logins };
  }

  async userAction(actor: Admin, id: string, actionInput: string) {
    assertId(id);
    const action = parse(UserAction, actionInput);
    const user = await this.db.client.user.findFirst({ where: { id, ...userScope(actor) }, include: { platformAdmin: { select: { id: true, superAdmin: true } } } });
    if (!user) throw new NotFoundException();
    if (id === actor.userId && ["suspend", "delete", "logout"].includes(action)) throw new ForbiddenException("Use your own account settings for your own account");
    // Platform admins can only be managed by a super admin (as the admins themselves can).
    if (user.platformAdmin && !actor.superAdmin) throw new ForbiddenException("Only a super admin can act on another platform admin's account");
    if (action === "password-reset") {
      const result = await this.auth.issuePasswordReset(id);
      await recordPlatformAudit(actor, { action: "platform.user_password_reset_sent", targetType: "User", targetId: id });
      return result;
    }
    const now = new Date();
    await this.db.client.$transaction(async (tx) => {
      const signOut = async () => {
        await tx.session.deleteMany({ where: { userId: id } });
        await tx.mfaChallenge.deleteMany({ where: { userId: id } });
        await endPlatformAccess(tx, id);
      };
      switch (action) {
        case "suspend":
          if (user.disabledAt) throw new BadRequestException("This account is already suspended");
          await assertSuperAdminRemains(tx, id);
          await tx.user.update({ where: { id }, data: { disabledAt: now } });
          await signOut();
          break;
        case "reactivate":
          if (user.deletedAt) throw new BadRequestException("Restore this account first");
          await tx.user.update({ where: { id }, data: { disabledAt: null, failedAuthCount: 0, authLockedUntil: null } });
          break;
        case "delete":
          if (user.deletedAt) throw new BadRequestException("This account is already deleted");
          await assertSuperAdminRemains(tx, id);
          await tx.user.update({ where: { id }, data: { deletedAt: now, disabledAt: user.disabledAt ?? now } });
          // Restoring the account must not silently restore admin rights.
          if (user.platformAdmin) await tx.platformAdmin.update({ where: { userId: id }, data: { status: "SUSPENDED" } });
          await signOut();
          break;
        case "restore":
          if (!user.deletedAt) throw new BadRequestException("This account is not deleted");
          // Stays suspended until someone reactivates it on purpose.
          await tx.user.update({ where: { id }, data: { deletedAt: null } });
          break;
        case "logout":
          await signOut();
          break;
        case "unlock":
          await tx.user.update({ where: { id }, data: { failedAuthCount: 0, authLockedUntil: null } });
          break;
      }
      await recordPlatformAudit(actor, { action: `platform.user_${action}`, targetType: "User", targetId: id }, tx);
    });
    return this.user(actor, id);
  }

  // ---------- Plans and settings ----------

  async settings() {
    const [rows, plans] = await Promise.all([
      this.db.client.platformSetting.findMany({ where: { key: { in: [FEATURE_DEFAULTS_KEY, REGISTRATION_OPEN_KEY, TRIAL_PLAN_KEY] } } }),
      this.db.client.plan.findMany({ orderBy: [{ active: "desc" }, { priceMonthlyPaise: "asc" }], include: { _count: { select: { organisations: true } } } }),
    ]);
    const value = (key: string) => rows.find((r) => r.key === key)?.value;
    const defaults = { ...Object.fromEntries(FEATURE_KEYS.map((k) => [k, true])), ...toFeaturePartial(value(FEATURE_DEFAULTS_KEY)) };
    const [trial, trialOptions] = await Promise.all([
      trialPlan(this.db.client),
      this.db.client.catalogueItem.findMany({ where: sellablePlanWhere(), orderBy: { position: "asc" }, select: { id: true, code: true, name: true } }),
    ]);
    const chosen = (value(TRIAL_PLAN_KEY) as { planItemId?: string } | undefined)?.planItemId ?? null;
    return {
      features: FEATURE_KEYS.map((key) => ({ key, ...FEATURES[key], enabledByDefault: defaults[key] })),
      registrationOpen: value(REGISTRATION_OPEN_KEY) !== false,
      // trial.plan null with a planItemId: the chosen plan is no longer sellable, so no trials start.
      trial: { days: TRIAL_DAYS, planItemId: chosen, plan: trial ? { id: trial.id, code: trial.code, name: trial.name } : null, options: trialOptions },
      plans: plans.map(({ _count, ...plan }) => ({ ...plan, organisations: _count.organisations })),
    };
  }

  async updateSettings(actor: Admin, input: unknown) {
    const data = parse(SettingsInput, input);
    await this.db.client.$transaction(async (tx) => {
      if (data.featureDefaults) {
        const current = toFeaturePartial((await tx.platformSetting.findUnique({ where: { key: FEATURE_DEFAULTS_KEY } }))?.value);
        const value = { ...current, ...data.featureDefaults };
        await tx.platformSetting.upsert({ where: { key: FEATURE_DEFAULTS_KEY }, create: { key: FEATURE_DEFAULTS_KEY, value, updatedById: actor.userId }, update: { value, updatedById: actor.userId } });
      }
      if (data.trialPlanItemId !== undefined) {
        if (data.trialPlanItemId && !await tx.catalogueItem.count({ where: sellablePlanWhere(data.trialPlanItemId) })) {
          throw new BadRequestException("Choose an active plan (not a placeholder) with a published version");
        }
        const value = { planItemId: data.trialPlanItemId };
        await tx.platformSetting.upsert({ where: { key: TRIAL_PLAN_KEY }, create: { key: TRIAL_PLAN_KEY, value, updatedById: actor.userId }, update: { value, updatedById: actor.userId } });
      }
      if (data.registrationOpen !== undefined) {
        await tx.platformSetting.upsert({ where: { key: REGISTRATION_OPEN_KEY }, create: { key: REGISTRATION_OPEN_KEY, value: data.registrationOpen, updatedById: actor.userId }, update: { value: data.registrationOpen, updatedById: actor.userId } });
      }
      await recordPlatformAudit(actor, { action: "platform.settings_updated", targetType: "PlatformSetting", metadata: data as Prisma.InputJsonValue }, tx);
    });
    // Other API processes pick the change up within 15 seconds (featureDefaults cache).
    forgetFeatureDefaults();
    return this.settings();
  }

  async createPlan(actor: Admin, input: unknown) {
    const data = parse(PlanInput, input);
    if (await this.db.client.plan.findUnique({ where: { code: data.code } })) throw new BadRequestException("A plan with this code exists");
    return this.db.client.$transaction(async (tx) => {
      const plan = await tx.plan.create({ data });
      await recordPlatformAudit(actor, { action: "platform.plan_created", targetType: "Plan", targetId: plan.id, metadata: data }, tx);
      return plan;
    });
  }

  async updatePlan(actor: Admin, id: string, input: unknown) {
    await this.findPlan(id, false);
    const data = parse(PlanInput.partial(), input);
    if (data.code) {
      const clash = await this.db.client.plan.findUnique({ where: { code: data.code } });
      if (clash && clash.id !== id) throw new BadRequestException("A plan with this code exists");
    }
    return this.db.client.$transaction(async (tx) => {
      const plan = await tx.plan.update({ where: { id }, data });
      await recordPlatformAudit(actor, { action: "platform.plan_updated", targetType: "Plan", targetId: id, metadata: data }, tx);
      return plan;
    });
  }

  private async findPlan(id: string, mustBeActive: boolean) {
    assertId(id);
    const plan = await this.db.client.plan.findUnique({ where: { id } });
    if (!plan) throw new BadRequestException("That plan does not exist");
    if (mustBeActive && !plan.active) throw new BadRequestException("That plan is retired");
    return plan;
  }

  // ---------- Audit and sign-in history ----------

  async auditLog(query: Record<string, string | undefined>) {
    const action = query.action?.trim().slice(0, 100);
    const rows = await this.db.client.platformAuditLog.findMany({
      where: {
        ...(action ? { action: { startsWith: action } } : {}),
        ...(query.tenantId && z.uuid().safeParse(query.tenantId).success ? { tenantId: query.tenantId } : {}),
        ...(query.actorUserId && z.uuid().safeParse(query.actorUserId).success ? { actorUserId: query.actorUserId } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50 + 1, ...cursorArgs(query.cursor),
    });
    const page = pageOf(rows, 50);
    return { ...page, data: await this.withActors(page.data) };
  }

  async logins(query: Record<string, string | undefined>) {
    const rows = await this.db.client.loginEvent.findMany({
      where: {
        ...(query.userId && z.uuid().safeParse(query.userId).success ? { userId: query.userId } : {}),
        ...(query.success === "true" ? { success: true } : query.success === "false" ? { success: false } : {}),
        ...(query.platform === "true" ? { platform: true } : {}),
        ...(query.email ? { email: { contains: query.email.trim().toLowerCase().slice(0, 100) } } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50 + 1, ...cursorArgs(query.cursor),
    });
    return pageOf(rows, 50);
  }

  /**
   * A support owner must be an admin who can see the organisation right now: active, with
   * tenants.view (or a super admin), and with this organisation inside any scope they have.
   */
  async assertSupportOwner(userId: string, organisationId: string) {
    const access = await platformAccessFor(userId);
    if (!access || !access.permissions.includes("tenants.view") || (access.organisationIds && !access.organisationIds.includes(organisationId))) {
      throw new BadRequestException("The support owner must be an active admin who can see this organisation");
    }
  }

  async namesOf(ids: Array<string | null>) {
    const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    const users = unique.length ? await this.db.client.user.findMany({ where: { id: { in: unique } }, select: { id: true, fullName: true } }) : [];
    return new Map(users.map((u) => [u.id, u]));
  }

  /** Adds the acting admin's name to audit rows (the log keeps only ids, so it never changes). */
  private async withActors<T extends { actorUserId: string | null }>(rows: T[]) {
    const ids = [...new Set(rows.map((r) => r.actorUserId).filter((id): id is string => Boolean(id)))];
    const users = ids.length ? await this.db.client.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true, email: true } }) : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => ({ ...r, actor: r.actorUserId ? byId.get(r.actorUserId) ?? null : null }));
  }
}
