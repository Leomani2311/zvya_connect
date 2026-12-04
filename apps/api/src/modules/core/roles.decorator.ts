import { Reflector } from "@nestjs/core";
import type { Permission } from "./permissions.js";

/**
 * Restricts a tenant-scoped route to members whose role grants this permission ("owner": owners only).
 * Enforced by TenantGuard. Routes without it allow any active member to read; any other method
 * needs the "records.write" permission.
 */
export const RequirePermission = Reflector.createDecorator<Permission | "owner">();
