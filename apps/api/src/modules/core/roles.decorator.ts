import { Reflector } from "@nestjs/core";
import type { MembershipRole } from "@zyva/database";

/**
 * Restricts a tenant-scoped route to the listed membership roles.
 * Enforced by TenantGuard; routes without it allow any active member
 * (analysts remain read-only).
 */
export const RequireRoles = Reflector.createDecorator<MembershipRole[]>();

export const ADMIN_ROLES: MembershipRole[] = ["OWNER", "ADMIN"];
