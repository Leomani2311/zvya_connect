import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { setDbContext } from "@zyva/database";
import { DatabaseService } from "./database.service.js";
import { permissionsFor } from "./permissions.js";
import type { AuthenticatedRequest } from "./request-context.js";
import { RequirePermission } from "./roles.decorator.js";

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly db: DatabaseService, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.userId) throw new UnauthorizedException();
    const organisationId = String(request.params.organisationId ?? "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(organisationId)) throw new ForbiddenException("Organisation context is required");
    const membership = await this.db.client.membership.findFirst({
      where: { organisationId, userId: request.userId, status: "ACTIVE", organisation: { status: "ACTIVE" } },
    });
    if (!membership) throw new ForbiddenException("Active organisation membership required");
    // From here on, row-level security limits every query of this request to this organisation.
    setDbContext({ organisationId });
    const customRole = membership.role === "CUSTOM" && membership.customRoleId
      ? await this.db.client.role.findFirst({ where: { organisationId, id: membership.customRoleId }, select: { permissions: true } })
      : null;
    const permissions = permissionsFor(membership.role, customRole?.permissions);

    const required = this.reflector.getAllAndOverride(RequirePermission, [context.getHandler(), context.getClass()]);
    const allowed = required === "owner" ? membership.role === "OWNER"
      : required ? permissions.includes(required)
      : ["GET", "HEAD"].includes(request.method) || permissions.includes("records.write");
    if (!allowed) {
      throw new ForbiddenException(!required && !permissions.includes("records.write") ? "Your role is read-only" : "Your role does not allow this action");
    }
    request.organisationId = organisationId;
    request.membershipRole = membership.role;
    request.membershipId = membership.id;
    request.permissions = permissions;
    return true;
  }
}
