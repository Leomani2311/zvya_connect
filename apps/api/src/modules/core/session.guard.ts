import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { DatabaseService } from "./database.service.js";
import type { AuthenticatedRequest } from "./request-context.js";

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.cookies?.zyva_session as string | undefined;
    if (!token) throw new UnauthorizedException();
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const session = await this.db.client.session.findUnique({
      where: { tokenHash },
      include: { user: { include: { memberships: { where: { status: "ACTIVE" } } } } },
    });
    if (!session || session.expiresAt <= new Date() || session.user.disabledAt) throw new UnauthorizedException();
    request.userId = session.userId;
    return true;
  }
}
