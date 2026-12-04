import { Global, Module } from "@nestjs/common";
import { AuditService } from "./audit.service.js";
import { DatabaseService } from "./database.service.js";
import { SessionGuard } from "./session.guard.js";
import { TenantGuard } from "./tenant.guard.js";
import { WebhooksService } from "./webhooks.service.js";

@Global()
@Module({
  providers: [DatabaseService, SessionGuard, TenantGuard, AuditService, WebhooksService],
  exports: [DatabaseService, SessionGuard, TenantGuard, AuditService, WebhooksService],
})
export class CoreModule {}
