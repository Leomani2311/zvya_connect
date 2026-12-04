import { MiddlewareConsumer, Module, NestModule, RequestMethod } from "@nestjs/common";
import { DbContextMiddleware } from "./core/db-context.middleware.js";
import { AppointmentsController } from "./appointments/appointments.controller.js";
import { AppointmentsService } from "./appointments/appointments.service.js";
import { AuthModule } from "./auth/auth.module.js";
import { AutomationModule } from "./automation/automation.module.js";
import { ReportsModule } from "./reports/reports.module.js";
import { IntegrationsModule } from "./integrations/integrations.module.js";
import { MessagingModule } from "./messaging/messaging.module.js";
import { CoreModule } from "./core/core.module.js";
import { CrmModule } from "./crm/crm.module.js";
import { DataModule } from "./data/data.module.js";
import { SetupController } from "./setup/setup.controller.js";
import { SetupService } from "./setup/setup.service.js";
import { TeamModule } from "./team/team.module.js";

// DataModule is listed before CrmModule so its fixed paths (/customers/export,
// /customers/duplicates, /customers/import) register before /customers/:customerId.
@Module({
  imports: [AuthModule, CoreModule, DataModule, CrmModule, AutomationModule, ReportsModule, MessagingModule, IntegrationsModule, TeamModule],
  controllers: [SetupController, AppointmentsController],
  providers: [SetupService, AppointmentsService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(DbContextMiddleware).forRoutes({ path: "{*path}", method: RequestMethod.ALL });
  }
}
