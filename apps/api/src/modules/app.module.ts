import { KnowledgeFilesModule } from "./knowledge/knowledge-files.module.js";
import { AiModule } from "./ai/ai.module.js";
import { InboxModule } from "./inbox/inbox.module.js";
import { MiddlewareConsumer, Module, NestModule, RequestMethod } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerModule } from "@nestjs/throttler";
import { ClientThrottlerGuard, DEFAULT_REQUESTS_PER_MINUTE } from "./core/throttle.js";
import { DbContextMiddleware } from "./core/db-context.middleware.js";
import { HealthController, ShutdownService } from "./core/lifecycle.js";
import { AppointmentsController } from "./appointments/appointments.controller.js";
import { AppointmentsService } from "./appointments/appointments.service.js";
import { AuthModule } from "./auth/auth.module.js";
import { AutomationModule } from "./automation/automation.module.js";
import { ReportsModule } from "./reports/reports.module.js";
import { BillingModule } from "./billing/billing.module.js";
import { IntegrationsModule } from "./integrations/integrations.module.js";
import { MessagingModule } from "./messaging/messaging.module.js";
import { KnowledgeModule } from "./knowledge/knowledge.module.js";
import { ProspectingModule } from "./prospecting/prospecting.controller.js";
import { FeedbackModule } from "./feedback/feedback.controller.js";
import { CoreModule } from "./core/core.module.js";
import { CrmModule } from "./crm/crm.module.js";
import { DataModule } from "./data/data.module.js";
import { SetupController } from "./setup/setup.controller.js";
import { SetupService } from "./setup/setup.service.js";
import { TeamModule } from "./team/team.module.js";
import { PlatformModule } from "./platform/platform.controller.js";
import { OnboardingModule } from "./onboarding/onboarding.module.js";

// DataModule is listed before CrmModule so its fixed paths (/customers/export,
// /customers/duplicates, /customers/import) register before /customers/:customerId.
@Module({
  // One rate limiter for the whole API, on every route; routes with sensitive actions set lower limits with @Throttle.
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: DEFAULT_REQUESTS_PER_MINUTE() }]), AuthModule, CoreModule, DataModule, CrmModule, AutomationModule, ReportsModule, MessagingModule, InboxModule, AiModule, KnowledgeModule, KnowledgeFilesModule, ProspectingModule, FeedbackModule, IntegrationsModule, TeamModule, PlatformModule, OnboardingModule, BillingModule],
  controllers: [HealthController, SetupController, AppointmentsController],
  providers: [ShutdownService, SetupService, AppointmentsService, { provide: APP_GUARD, useClass: ClientThrottlerGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(DbContextMiddleware).forRoutes({ path: "{*path}", method: RequestMethod.ALL });
  }
}
