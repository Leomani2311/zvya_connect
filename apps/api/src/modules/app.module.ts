import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module.js";
import { CoreModule } from "./core/core.module.js";
import { CrmModule } from "./crm/crm.module.js";

@Module({ imports: [AuthModule, CoreModule, CrmModule] })
export class AppModule {}
