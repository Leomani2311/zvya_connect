import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { BlockList, isIPv4, isIPv6 } from "node:net";
import { prisma, runAsSystem } from "@zyva/database";

/**
 * What a platform admin can be allowed to do. Super admins have all of these. Creating super admins
 * and editing roles is not a permission: only super admins can do it ("super" below).
 */
export const PLATFORM_PERMISSIONS = {
  "tenants.view": { label: "View organisations", description: "List organisations, their usage, members and access history" },
  "tenants.manage": { label: "Manage organisations", description: "Create, suspend, reactivate and configure organisations, plans and features" },
  "tenants.enter": { label: "Switch into organisations", description: "Open an organisation's workspace for a limited time, with a recorded reason" },
  "users.view": { label: "View users", description: "Search users, their sign-in history and sessions" },
  "users.manage": { label: "Manage users", description: "Suspend, delete, restore, sign out and send password resets" },
  "plans.manage": { label: "Manage plans", description: "Plan prices and usage limits" },
  "payments.refund": { label: "Refund payments", description: "Refund an organisation's payments (through Cashfree, or recorded as paid back), which issues a credit note and can end the paid plan" },
  "payments.record": { label: "Record payments", description: "Record bank transfers and cheques as payments, which start or renew an organisation's paid plan at catalogue prices" },
  "settings.manage": { label: "Manage platform settings", description: "Default feature switches and sign-up" },
  "templates.manage": { label: "Manage business templates", description: "Industries, business types and sizes, the module catalogue, and template versions (draft, preview, publish)" },
  "audit.view": { label: "View platform audit", description: "Platform audit log and sign-in history" },
  "system.view": { label: "View system health", description: "Database, security checks and background jobs" },
  "exports.run": { label: "Export lists", description: "Download the organisation list as CSV (recorded in the platform audit, limited to the admin's organisations)" },
  "admins.manage": { label: "Manage the admin team", description: "Invite, change, suspend and remove admins who are not super admins, giving at most the permissions you hold yourself" },
} as const;

export type PlatformPermission = keyof typeof PLATFORM_PERMISSIONS;
export const PLATFORM_PERMISSION_KEYS = Object.keys(PLATFORM_PERMISSIONS) as PlatformPermission[];
export const isPlatformPermission = (value: string): value is PlatformPermission => Object.hasOwn(PLATFORM_PERMISSIONS, value);

/**
 * Permissions that can be limited to some organisations. An admin with an organisation scope keeps
 * only these from their role: the others (settings, plans, templates, audit, health, the admin
 * team) act on the whole platform, so a limited admin never gets them.
 */
export const SCOPABLE_PERMISSIONS: readonly PlatformPermission[] = ["tenants.view", "tenants.manage", "tenants.enter", "users.view", "users.manage", "exports.run", "payments.record", "payments.refund"];

/** The platform permission a route needs; "super": super admins only. Enforced by PlatformGuard. */
export const RequirePlatform = Reflector.createDecorator<PlatformPermission | "super">();

export const ADMIN_COOKIE = "zyva_admin_session";
/** The admin cookie is sent only to the admin API, never to workspace routes. */
export const ADMIN_COOKIE_PATH = "/api/v1/platform";
export const idleMinutes = () => Math.max(5, Number(process.env.PLATFORM_SESSION_IDLE_MINUTES ?? 30) || 30);
export const sessionHours = () => Math.min(24, Math.max(1, Number(process.env.PLATFORM_SESSION_HOURS ?? 8) || 8));

/**
 * The one email domain platform admins must belong to (SUPER_ADMIN_EMAIL_DOMAIN, e.g. "zyvacare.com").
 * Unset: nobody can be a platform admin and the admin console refuses every sign-in.
 */
export function adminEmailDomain(): string | null {
  const domain = (process.env.SUPER_ADMIN_EMAIL_DOMAIN ?? "zyvacare.com").trim().toLowerCase().replace(/^@/, "");
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(domain) ? domain : null;
}

/** True only for an address exactly on the admin domain (not a subdomain, not a look-alike). */
export function isAdminEmail(email: string) {
  const domain = adminEmailDomain();
  if (!domain) return false;
  const at = email.lastIndexOf("@");
  return at > 0 && email.slice(at + 1).toLowerCase() === domain;
}

export function assertAdminEmail(email: string) {
  const domain = adminEmailDomain();
  if (!domain) throw new ForbiddenException("Platform admins are turned off: set SUPER_ADMIN_EMAIL_DOMAIN on the API server");
  if (!isAdminEmail(email)) throw new ForbiddenException(`Only @${domain} accounts can be platform admins`);
}

let allowList: { raw: string; list: BlockList | null } | null = null;

/**
 * PLATFORM_ADMIN_IP_ALLOWLIST: comma-separated addresses or CIDR ranges (IPv4 or IPv6) the admin
 * console accepts requests from. Unset or empty: any address. Uses the client IP as resolved by
 * clientIp() (TRUSTED_PROXY_HOPS / CLIENT_IP_HEADER).
 */
export function ipAllowed(ip: string) {
  const raw = (process.env.PLATFORM_ADMIN_IP_ALLOWLIST ?? "").trim();
  if (!raw) return true;
  if (allowList?.raw !== raw) {
    const list = new BlockList();
    for (const entry of raw.split(",").map((value) => value.trim()).filter(Boolean)) {
      const [address, bits] = entry.split("/");
      const type = isIPv4(address!) ? "ipv4" : isIPv6(address!) ? "ipv6" : null;
      if (!type) continue; // an invalid entry allows nothing
      if (bits === undefined) list.addAddress(address!, type);
      else list.addSubnet(address!, Number(bits), type);
    }
    allowList = { raw, list };
  }
  const address = ip.startsWith("::ffff:") && isIPv4(ip.slice(7)) ? ip.slice(7) : ip;
  const type = isIPv4(address) ? "ipv4" : isIPv6(address) ? "ipv6" : null;
  return Boolean(type && allowList.list?.check(address, type));
}

export type PlatformAccess = {
  adminId: string; userId: string; superAdmin: boolean; permissions: PlatformPermission[];
  /** The organisations this admin is limited to; null: every organisation. */
  organisationIds: string[] | null;
  accessExpiresAt: Date | null;
};

const expired = (at: Date | null) => Boolean(at && at.getTime() <= Date.now());

/**
 * Whether this user may use the admin console right now, and with which permissions: an active,
 * unexpired PlatformAdmin record, an active and verified account on the admin email domain, and
 * two-step verification on. Checked at sign-in and on every admin request, so taking any of these
 * away (or the expiry passing) takes access away at once.
 */
export async function platformAccessFor(userId: string): Promise<PlatformAccess | null> {
  // System context: platform tables are readable only there.
  const admin = await runAsSystem(() => prisma.platformAdmin.findUnique({
    where: { userId },
    include: { role: { select: { permissions: true } }, scopes: { select: { organisationId: true } }, user: { select: { emailNormalized: true, emailVerifiedAt: true, disabledAt: true, deletedAt: true, mfaEnabledAt: true } } },
  }));
  if (!admin || admin.status !== "ACTIVE" || expired(admin.accessExpiresAt)) return null;
  const { user } = admin;
  if (user.disabledAt || user.deletedAt || !user.emailVerifiedAt || !user.mfaEnabledAt || !isAdminEmail(user.emailNormalized)) return null;
  if (admin.superAdmin) return { adminId: admin.id, userId, superAdmin: true, permissions: [...PLATFORM_PERMISSION_KEYS], organisationIds: null, accessExpiresAt: null };
  const organisationIds = admin.scopes.length ? admin.scopes.map((s) => s.organisationId) : null;
  const permissions = (admin.role?.permissions ?? []).filter(isPlatformPermission).filter((p) => !organisationIds || SCOPABLE_PERMISSIONS.includes(p));
  return { adminId: admin.id, userId, superAdmin: false, permissions, organisationIds, accessExpiresAt: admin.accessExpiresAt };
}

/** True when the user is an active platform admin on the admin domain (two-step verification aside). */
export async function isPlatformAdminCandidate(userId: string) {
  const admin = await runAsSystem(() => prisma.platformAdmin.findUnique({ where: { userId }, include: { user: { select: { emailNormalized: true } } } }));
  return Boolean(admin && admin.status === "ACTIVE" && !expired(admin.accessExpiresAt) && isAdminEmail(admin.user.emailNormalized));
}
