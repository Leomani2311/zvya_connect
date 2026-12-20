import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { runAsSystem, setDbContext } from "@zyva/database";
import { DatabaseService } from "./database.service.js";
import type { AuthenticatedRequest } from "./request-context.js";
import { hashToken } from "./tokens.js";

const LAST_SEEN_EVERY_MS = 5 * 60 * 1000;
/** Account routes a platform admin's organisation-access session may use; the rest belong to their own account. */
const ACCESS_GRANT_AUTH_ROUTES = /\/auth\/me\/?$/;

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.cookies?.zyva_session as string | undefined;
    if (!token) throw new UnauthorizedException();
    const session = await this.db.client.session.findUnique({
      where: { tokenHash: hashToken(token) },
      select: {
        id: true, userId: true, expiresAt: true, lastSeenAt: true, platform: true, accessGrantId: true,
        user: { select: { disabledAt: true, deletedAt: true } },
      },
    });
    const now = Date.now();
    // Admin console sessions (zyva_admin_session) are never accepted here, even if sent in this cookie.
    if (!session || session.platform || session.expiresAt.getTime() <= now || session.user.disabledAt || session.user.deletedAt) throw new UnauthorizedException();
    // System context: the grant belongs to an organisation and no tenant context is set yet.
    const grant = session.accessGrantId
      ? await runAsSystem(() => this.db.client.tenantAccessGrant.findUnique({ where: { id: session.accessGrantId! }, select: { id: true, organisationId: true, expiresAt: true, endedAt: true, reason: true } }))
      : null;
    if (session.accessGrantId && (!grant || grant.endedAt || grant.expiresAt.getTime() <= now)) throw new UnauthorizedException("Your access to this organisation has ended");
    if (grant && request.path.includes("/auth/") && !ACCESS_GRANT_AUTH_ROUTES.test(request.path)) {
      throw new ForbiddenException("Not available while you are signed in to an organisation as a platform admin");
    }
    // "Last active" in the list of signed-in devices; written at most every five minutes.
    if (!session.lastSeenAt || now - session.lastSeenAt.getTime() > LAST_SEEN_EVERY_MS) {
      await this.db.client.session.updateMany({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
    }
    request.userId = session.userId;
    request.sessionId = session.id;
    request.accessGrant = grant ? { id: grant.id, organisationId: grant.organisationId, expiresAt: grant.expiresAt, reason: grant.reason } : null;
    setDbContext({ userId: session.userId });
    return true;
  }
}
