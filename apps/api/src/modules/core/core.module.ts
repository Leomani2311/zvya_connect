import { Global, Module } from "@nestjs/common";
import { AuditService } from "./audit.service.js";
import { DatabaseService } from "./database.service.js";
import { SessionGuard } from "./session.guard.js";
import { TenantGuard } from "./tenant.guard.js";

@Global()
@Module({ providers: [DatabaseService, SessionGuard, TenantGuard, AuditService], exports: [DatabaseService, SessionGuard, TenantGuard, AuditService] })
export class CoreModule {}
