import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { setDbContext } from "@zyva/database";
import { DatabaseService } from "./database.service.js";
import type { AuthenticatedRequest } from "./request-context.js";
import { hashToken } from "./tokens.js";

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly db: DatabaseService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.cookies?.zyva_session as string | undefined;
    if (!token) throw new UnauthorizedException();
    const session = await this.db.client.session.findUnique({
      where: { tokenHash: hashToken(token) },
      select: { userId: true, expiresAt: true, user: { select: { disabledAt: true } } },
    });
    if (!session || session.expiresAt <= new Date() || session.user.disabledAt) throw new UnauthorizedException();
    request.userId = session.userId;
    setDbContext({ userId: session.userId });
    return true;
  }
}
