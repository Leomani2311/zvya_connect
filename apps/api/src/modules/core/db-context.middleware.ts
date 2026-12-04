import { Injectable, NestMiddleware } from "@nestjs/common";
import { runWithDbContext } from "@zyva/database";
import type { NextFunction, Request, Response } from "express";

/**
 * Opens an empty database context for each request; SessionGuard, TenantGuard and ApiKeyGuard
 * fill it in once they have authenticated the caller. Until then, row-level security hides
 * every tenant-owned row. Registered through MiddlewareConsumer so it runs after body parsing
 * (stream callbacks would otherwise drop the async context).
 */
@Injectable()
export class DbContextMiddleware implements NestMiddleware {
  use(_request: Request, _response: Response, next: NextFunction) {
    void runWithDbContext({}, () => next());
  }
}
