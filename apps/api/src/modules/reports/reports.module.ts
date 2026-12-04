import { Body, Controller, Get, HttpCode, Module, Post, Put, Query, UseGuards } from "@nestjs/common";
import { Throttle, ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { RequireRoles } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { ReportsService } from "./reports.service.js";

@UseGuards(ThrottlerGuard, SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/reports")
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}
  @Get("summary") summary(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.reports.summary(ctx.organisationId, query); }
  @Get("spend") spend(@RequestCtx() ctx: Ctx) { return this.reports.listSpend(ctx.organisationId); }
  @Get("lead-scores") scores(@RequestCtx() ctx: Ctx, @Query("pipelineId") pipelineId?: string) { return this.reports.leadScores(ctx.organisationId, pipelineId); }
  @Post("insights") @HttpCode(200) @Throttle({ default: { limit: 5, ttl: 60_000 } }) @RequireRoles(["OWNER", "ADMIN", "MARKETING_MANAGER", "SALES_MANAGER", "ANALYST"])
  insights(@RequestCtx() ctx: Ctx, @Body() body: Record<string, string>) { return this.reports.insights(ctx.organisationId, body ?? {}); }
  @Put("spend") @RequireRoles(["OWNER", "ADMIN", "MARKETING_MANAGER"]) setSpend(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.reports.setSpend(ctx, body); }
}

@Module({ imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }])], controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
