import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { runAsSystem, setDbContext } from "@zyva/database";
import { DatabaseService } from "./database.service.js";
import { featureOff, organisationFeatures, RequireFeature, type FeatureKey } from "./features.js";
import { permissionsFor } from "./permissions.js";
import type { AuthenticatedRequest } from "./request-context.js";
import { RequirePermission } from "./roles.decorator.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class TenantGuard implements CanActivate {
  constructor(private readonly db: DatabaseService, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.userId) throw new UnauthorizedException();
    const organisationId = String(request.params.organisationId ?? "");
    if (!UUID.test(organisationId)) throw new ForbiddenException("Organisation context is required");

    let access: { role: string; membershipId?: string; permissions: ReturnType<typeof permissionsFor>; featureOverrides: unknown };
    if (request.accessGrant) {
      // A platform admin who switched into one organisation: that organisation only, with the
      // permissions of a built-in Admin (never Owner). SessionGuard has checked the grant is live.
      if (request.accessGrant.organisationId !== organisationId) throw new ForbiddenException("Your platform access covers another organisation");
      const organisation = await runAsSystem(() => this.db.client.organisation.findFirst({ where: { id: organisationId, status: "ACTIVE" }, select: { featureOverrides: true } }));
      if (!organisation) throw new ForbiddenException("This organisation is not active");
      access = { role: "ADMIN", permissions: permissionsFor("ADMIN"), featureOverrides: organisation.featureOverrides };
    } else {
      const membership = await this.db.client.membership.findFirst({
        where: { organisationId, userId: request.userId, status: "ACTIVE", organisation: { status: "ACTIVE" } },
        include: { organisation: { select: { featureOverrides: true } } },
      });
      if (!membership) throw new ForbiddenException("Active organisation membership required");
      access = { role: membership.role, membershipId: membership.id, permissions: [], featureOverrides: membership.organisation.featureOverrides };
      // From here on, row-level security limits every query of this request to this organisation.
      setDbContext({ organisationId });
      const customRole = membership.role === "CUSTOM" && membership.customRoleId
        ? await this.db.client.role.findFirst({ where: { organisationId, id: membership.customRoleId }, select: { permissions: true } })
        : null;
      access.permissions = permissionsFor(membership.role, customRole?.permissions);
    }
    setDbContext({ organisationId });
    const { permissions } = access;

    const features = await organisationFeatures(organisationId, access.featureOverrides);
    const needed = (this.reflector.getAll(RequireFeature, [context.getClass(), context.getHandler()]) as Array<FeatureKey | undefined>).filter((key): key is FeatureKey => Boolean(key));
    const missing = needed.find((key) => !features[key]);
    if (missing) throw featureOff(missing);

    const required = this.reflector.getAllAndOverride(RequirePermission, [context.getHandler(), context.getClass()]);
    const allowed = required === "owner" ? access.role === "OWNER"
      : required ? permissions.includes(required)
      : ["GET", "HEAD"].includes(request.method) || permissions.includes("records.write");
    if (!allowed) {
      throw new ForbiddenException(!required && !permissions.includes("records.write") ? "Your role is read-only" : "Your role does not allow this action");
    }
    request.organisationId = organisationId;
    request.membershipRole = access.role;
    request.membershipId = access.membershipId;
    request.permissions = permissions;
    request.features = features;
    return true;
  }
}
