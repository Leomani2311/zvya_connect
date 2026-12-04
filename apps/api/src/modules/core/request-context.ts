import { createParamDecorator, ExecutionContext } from "@nestjs/common";
import type { Request } from "express";
import type { Permission } from "./permissions.js";

export type AuthenticatedRequest = Request & {
  userId?: string;
  organisationId?: string;
  membershipRole?: string;
  membershipId?: string;
  permissions?: Permission[];
};

/** The tenant and acting user for an organisation-scoped request (set by SessionGuard + TenantGuard). */
export type Ctx = { organisationId: string; userId: string | null; role?: string; membershipId?: string; permissions?: Permission[] };

export const RequestCtx = createParamDecorator((_data: unknown, context: ExecutionContext): Ctx => {
  const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
  return { organisationId: request.organisationId!, userId: request.userId ?? null, role: request.membershipRole, membershipId: request.membershipId, permissions: request.permissions };
});
