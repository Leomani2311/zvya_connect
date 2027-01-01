import { BANDS, SCORE_BASE, SCORING_RULES } from "./scoring.js";
import { Body, Controller, Get, HttpCode, Module, Post, Put, Query, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequireFeature } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { ReportsService } from "./reports.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Throttle({ default: { limit: 300, ttl: 60_000 } })
@Controller("organisations/:organisationId/reports")
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}
  @Get("summary") @RequireFeature("reports") summary(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.reports.summary(ctx.organisationId, query); }
  @Get("spend") @RequireFeature("reports") spend(@RequestCtx() ctx: Ctx) { return this.reports.listSpend(ctx.organisationId); }
  @Get("lead-scoring") scoring() { return { base: SCORE_BASE, bands: BANDS, rules: SCORING_RULES, method: "rules" }; }
  @Get("lead-scores") scores(@RequestCtx() ctx: Ctx, @Query("pipelineId") pipelineId?: string) { return this.reports.leadScores(ctx.organisationId, pipelineId); }
  @Post("insights") @HttpCode(200) @Throttle({ default: { limit: 5, ttl: 60_000 } }) @RequirePermission("reports.insights") @RequireFeature("reports") @RequireFeature("aiInsights")
  insights(@RequestCtx() ctx: Ctx, @Body() body: Record<string, string>) { return this.reports.insights(ctx, body ?? {}); }
  @Put("spend") @RequirePermission("reports.spend") @RequireFeature("reports") setSpend(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.reports.setSpend(ctx, body); }
}

@Module({ controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
