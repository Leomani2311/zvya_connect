import { Global, Module } from "@nestjs/common";
import { DatabaseService } from "./database.service.js";
import { SessionGuard } from "./session.guard.js";
import { TenantGuard } from "./tenant.guard.js";

@Global()
@Module({ providers: [DatabaseService, SessionGuard, TenantGuard], exports: [DatabaseService, SessionGuard, TenantGuard] })
export class CoreModule {}
