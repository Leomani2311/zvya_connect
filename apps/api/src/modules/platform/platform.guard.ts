import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { runAsSystem, setDbContext } from "@zyva/database";
import type { Request } from "express";
import { DatabaseService } from "../core/database.service.js";
import { clientIp } from "../core/throttle.js";
import { hashToken } from "../core/tokens.js";
import { ADMIN_COOKIE, idleMinutes, ipAllowed, platformAccessFor, RequirePlatform, type PlatformAccess } from "./platform-access.js";

export type PlatformRequest = Request & { platform?: PlatformAccess & { sessionId: string; ip: string; expiresAt: Date } };

const LAST_SEEN_EVERY_MS = 60 * 1000;

/** Refuses the admin console from addresses outside PLATFORM_ADMIN_IP_ALLOWLIST. */
export function assertAdminNetwork(request: Request) {
  const ip = clientIp(request);
  if (!ipAllowed(ip)) throw new ForbiddenException("The admin console is not available from this network");
  return ip;
}

/**
 * Admin console requests: allowed network, an unexpired platform session (zyva_admin_session) used
 * within the idle timeout, and an admin who still qualifies (platformAccessFor) with the route's
 * permission. The request then runs in the system context: the console works across organisations.
 */
@Injectable()
export class PlatformGuard implements CanActivate {
  constructor(private readonly db: DatabaseService, private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<PlatformRequest>();
    const ip = assertAdminNetwork(request);
    const token = request.cookies?.[ADMIN_COOKIE] as string | undefined;
    if (!token) throw new UnauthorizedException("Sign in to the admin console");
    const session = await runAsSystem(() => this.db.client.session.findUnique({
      where: { tokenHash: hashToken(token) }, select: { id: true, userId: true, platform: true, expiresAt: true, lastSeenAt: true, createdAt: true },
    }));
    const now = Date.now();
    if (!session || !session.platform || session.expiresAt.getTime() <= now) throw new UnauthorizedException("Your admin session has ended. Sign in again.");
    const lastActive = (session.lastSeenAt ?? session.createdAt).getTime();
    if (now - lastActive > idleMinutes() * 60 * 1000) {
      await runAsSystem(() => this.db.client.session.deleteMany({ where: { id: session.id } }));
      throw new UnauthorizedException("Your admin session timed out after inactivity. Sign in again.");
    }
    const access = await platformAccessFor(session.userId);
    if (!access) {
      await runAsSystem(() => this.db.client.session.deleteMany({ where: { userId: session.userId, platform: true } }));
      throw new UnauthorizedException("Your admin access has been removed");
    }
    const required = this.reflector.getAllAndOverride(RequirePlatform, [context.getHandler(), context.getClass()]);
    if (required === "super" && !access.superAdmin) throw new ForbiddenException("Only a super admin can do this");
    if (required && required !== "super" && !access.permissions.includes(required)) throw new ForbiddenException("Your admin role does not allow this");
    if (now - lastActive > LAST_SEEN_EVERY_MS) {
      await runAsSystem(() => this.db.client.$transaction([
        this.db.client.session.updateMany({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } }),
        this.db.client.platformAdmin.updateMany({ where: { id: access.adminId }, data: { lastActiveAt: new Date(now) } }),
      ]));
    }
    request.platform = { ...access, sessionId: session.id, ip, expiresAt: session.expiresAt };
    setDbContext({ system: true, userId: session.userId });
    return true;
  }
}
