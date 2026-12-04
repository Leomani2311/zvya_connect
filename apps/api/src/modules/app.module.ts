import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module.js";
import { CoreModule } from "./core/core.module.js";
import { CrmModule } from "./crm/crm.module.js";
import { DataModule } from "./data/data.module.js";

// DataModule is listed before CrmModule so its fixed paths (/customers/export,
// /customers/duplicates, /customers/import) register before /customers/:customerId.
@Module({ imports: [AuthModule, CoreModule, DataModule, CrmModule] })
export class AppModule {}
