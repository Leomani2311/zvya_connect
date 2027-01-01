import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Module, Param, Patch, Post, Put, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { AuthenticatedRequest } from "../core/request-context.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { OnboardingService } from "./onboarding.service.js";
import { WorkspaceService } from "./workspace.service.js";

/** The signed-in person, refusing a platform admin who has switched into an organisation. */
function personOf(request: AuthenticatedRequest) {
  if (request.accessGrant) throw new ForbiddenException("Not available while you are signed in to an organisation as a platform admin");
  return request.userId!;
}

/**
 * Template-first onboarding for a signed-in user: browse the catalogue, save answers as they go,
 * get a recommendation, and create the organisation from the confirmed summary.
 */
@UseGuards(SessionGuard)
@Controller("onboarding")
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}
  @Get("catalog") catalog() { return this.onboarding.catalogue(); }
  @Get("session") session(@Req() req: AuthenticatedRequest) { return this.onboarding.current(personOf(req)); }
  @Put("session") @Throttle({ default: { limit: 120, ttl: 60_000 } }) save(@Req() req: AuthenticatedRequest, @Body() body: unknown) { return this.onboarding.save(personOf(req), body); }
  @Delete("session") @HttpCode(204) async discard(@Req() req: AuthenticatedRequest) { await this.onboarding.discard(personOf(req)); }
  @Post("recommendation") @HttpCode(200) recommendation(@Body() body: unknown) { return this.onboarding.recommendation(body); }
  @Post("complete") @HttpCode(200) @Throttle({ default: { limit: 10, ttl: 60_000 } }) complete(@Req() req: AuthenticatedRequest, @Body() body: unknown) { return this.onboarding.complete(personOf(req), body); }
}

/** An organisation's template configuration: profile, modules and workflow presets. */
@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/workspace")
export class WorkspaceController {
  constructor(private readonly workspace: WorkspaceService) {}
  @Get() overview(@RequestCtx() ctx: Ctx) { return this.workspace.overview(ctx); }
  @Patch("modules/:moduleKey") @RequirePermission("settings.manage") setModule(@RequestCtx() ctx: Ctx, @Param("moduleKey") key: string, @Body() body: unknown) { return this.workspace.setModule(ctx, key, body); }
  @Post("workflows/:workflowId/approve") @HttpCode(200) @RequirePermission("settings.manage") approve(@RequestCtx() ctx: Ctx, @Param("workflowId") id: string) { return this.workspace.approveWorkflow(ctx, id); }
  @Post("workflows/:workflowId/dismiss") @HttpCode(200) @RequirePermission("settings.manage") dismiss(@RequestCtx() ctx: Ctx, @Param("workflowId") id: string) { return this.workspace.dismissWorkflow(ctx, id); }
}

@Module({ controllers: [OnboardingController, WorkspaceController], providers: [OnboardingService, WorkspaceService] })
export class OnboardingModule {}
