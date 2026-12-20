import { createParamDecorator, ExecutionContext } from "@nestjs/common";
import type { Request } from "express";
import type { FeatureMap } from "./features.js";
import type { Permission } from "./permissions.js";

/** A platform admin's time-limited access to one organisation (TenantAccessGrant), set by SessionGuard. */
export type AccessGrantInfo = { id: string; organisationId: string; expiresAt: Date; reason: string };

export type AuthenticatedRequest = Request & {
  userId?: string;
  /** Id of the Session row that authenticated this request (set by SessionGuard). */
  sessionId?: string;
  /** Set when the session belongs to a platform admin who switched into one organisation. */
  accessGrant?: AccessGrantInfo | null;
  organisationId?: string;
  membershipRole?: string;
  membershipId?: string;
  permissions?: Permission[];
  features?: FeatureMap;
};

/** The tenant and acting user for an organisation-scoped request (set by SessionGuard + TenantGuard). */
export type Ctx = { organisationId: string; userId: string | null; role?: string; membershipId?: string; permissions?: Permission[]; features?: FeatureMap; platformAccess?: boolean };

export const RequestCtx = createParamDecorator((_data: unknown, context: ExecutionContext): Ctx => {
  const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
  return {
    organisationId: request.organisationId!, userId: request.userId ?? null, role: request.membershipRole, membershipId: request.membershipId,
    permissions: request.permissions, features: request.features, platformAccess: Boolean(request.accessGrant),
  };
});
