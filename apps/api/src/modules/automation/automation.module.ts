import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { ADMIN_ROLES, RequireRoles } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { AutomationService } from "./automation.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/automations")
export class AutomationController {
  constructor(private readonly automation: AutomationService) {}
  @Get() list(@RequestCtx() ctx: Ctx) { return this.automation.list(ctx.organisationId); }
  @Post() @RequireRoles(ADMIN_ROLES) create(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.automation.create(ctx, body); }
  @Patch(":ruleId") @RequireRoles(ADMIN_ROLES) update(@RequestCtx() ctx: Ctx, @Param("ruleId") id: string, @Body() body: unknown) { return this.automation.update(ctx, id, body); }
  @Delete(":ruleId") @RequireRoles(ADMIN_ROLES) @HttpCode(204) async remove(@RequestCtx() ctx: Ctx, @Param("ruleId") id: string) { await this.automation.remove(ctx, id); }
}

@Module({ controllers: [AutomationController], providers: [AutomationService], exports: [AutomationService] })
export class AutomationModule {}
