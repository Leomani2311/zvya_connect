import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { setDbContext } from "@zyva/database";
import { DatabaseService } from "./database.service.js";
import type { AuthenticatedRequest } from "./request-context.js";
import { RequireRoles } from "./roles.decorator.js";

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
    if (membership.role === "ANALYST" && !["GET", "HEAD"].includes(request.method)) {
      throw new ForbiddenException("Analyst role is read-only");
    }
    const allowedRoles = this.reflector.getAllAndOverride(RequireRoles, [context.getHandler(), context.getClass()]);
    if (allowedRoles?.length && !allowedRoles.includes(membership.role)) {
      throw new ForbiddenException("Your role does not allow this action");
    }
    request.organisationId = organisationId;
    request.membershipRole = membership.role;
    // From here on, row-level security limits every query of this request to this organisation.
    setDbContext({ organisationId });
    return true;
  }
}
