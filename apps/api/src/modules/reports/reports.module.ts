import { Body, Controller, Get, Module, Put, Query, UseGuards } from "@nestjs/common";
import { RequireRoles } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { ReportsService } from "./reports.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/reports")
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}
  @Get("summary") summary(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.reports.summary(ctx.organisationId, query); }
  @Get("spend") spend(@RequestCtx() ctx: Ctx) { return this.reports.listSpend(ctx.organisationId); }
  @Put("spend") @RequireRoles(["OWNER", "ADMIN", "MARKETING_MANAGER"]) setSpend(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.reports.setSpend(ctx, body); }
}

@Module({ controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
