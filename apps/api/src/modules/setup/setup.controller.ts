import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, UseGuards } from "@nestjs/common";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { SetupService } from "./setup.service.js";

/** Workspace configuration. Everyone can read it; only owners/admins can change it. */
@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId")
export class SetupController {
  constructor(private readonly setup: SetupService) {}

  @Get("pipelines") pipelines(@RequestCtx() ctx: Ctx, @Query("includeArchived") archived?: string) { return this.setup.listPipelines(ctx.organisationId, archived === "true"); }
  @Get("pipeline-templates") pipelineTemplates(@RequestCtx() ctx: Ctx) { return this.setup.pipelineTemplates(ctx.organisationId); }
  @Post("pipelines") @RequirePermission("settings.manage") createPipeline(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.setup.createPipeline(ctx, body); }
  @Patch("pipelines/:pipelineId") @RequirePermission("settings.manage") updatePipeline(@RequestCtx() ctx: Ctx, @Param("pipelineId") id: string, @Body() body: unknown) { return this.setup.updatePipeline(ctx, id, body); }
  @Post("pipelines/:pipelineId/stages") @RequirePermission("settings.manage") addStage(@RequestCtx() ctx: Ctx, @Param("pipelineId") id: string, @Body() body: unknown) { return this.setup.addStage(ctx, id, body); }
  @Put("pipelines/:pipelineId/stage-order") @RequirePermission("settings.manage") reorder(@RequestCtx() ctx: Ctx, @Param("pipelineId") id: string, @Body() body: unknown) { return this.setup.reorderStages(ctx, id, body); }
  @Patch("stages/:stageId") @RequirePermission("settings.manage") updateStage(@RequestCtx() ctx: Ctx, @Param("stageId") id: string, @Body() body: unknown) { return this.setup.updateStage(ctx, id, body); }
  @Delete("stages/:stageId") @RequirePermission("settings.manage") deleteStage(@RequestCtx() ctx: Ctx, @Param("stageId") id: string, @Query("moveTo") moveTo?: string) { return this.setup.deleteStage(ctx, id, moveTo); }

  @Get("lead-sources") sources(@RequestCtx() ctx: Ctx, @Query("includeInactive") inactive?: string, @Query("counts") counts?: string) { return this.setup.listSources(ctx.organisationId, inactive === "true", counts === "true"); }
  @Post("lead-sources") @RequirePermission("settings.manage") createSource(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.setup.createSource(ctx, body); }
  @Patch("lead-sources/:sourceId") @RequirePermission("settings.manage") updateSource(@RequestCtx() ctx: Ctx, @Param("sourceId") id: string, @Body() body: unknown) { return this.setup.updateSource(ctx, id, body); }

  @Get("custom-fields") fields(@RequestCtx() ctx: Ctx, @Query("entity") entity?: string, @Query("includeArchived") archived?: string) { return this.setup.listFields(ctx.organisationId, entity, archived === "true"); }
  @Post("custom-fields") @RequirePermission("settings.manage") createField(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.setup.createField(ctx, body); }
  @Patch("custom-fields/:fieldId") @RequirePermission("settings.manage") updateField(@RequestCtx() ctx: Ctx, @Param("fieldId") id: string, @Body() body: unknown) { return this.setup.updateField(ctx, id, body); }
}
