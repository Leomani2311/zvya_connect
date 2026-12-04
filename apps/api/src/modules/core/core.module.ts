import { Global, Module } from "@nestjs/common";
import { AuditService } from "./audit.service.js";
import { DatabaseService } from "./database.service.js";
import { SessionGuard } from "./session.guard.js";
import { TenantGuard } from "./tenant.guard.js";
import { ScheduleService } from "./schedule.service.js";
import { WebhooksService } from "./webhooks.service.js";

@Global()
@Module({
  providers: [DatabaseService, SessionGuard, TenantGuard, AuditService, WebhooksService, ScheduleService],
  exports: [DatabaseService, SessionGuard, TenantGuard, AuditService, WebhooksService, ScheduleService],
})
export class CoreModule {}
