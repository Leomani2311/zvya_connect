import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { CrmService } from "./crm.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/customers")
export class CustomerController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.crm.listCustomers(ctx.organisationId, query); }
  @Post() create(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.crm.createCustomer(ctx, body); }
  @Get(":customerId") get(@RequestCtx() ctx: Ctx, @Param("customerId") id: string) { return this.crm.getCustomer(ctx.organisationId, id); }
  @Patch(":customerId") update(@RequestCtx() ctx: Ctx, @Param("customerId") id: string, @Body() body: unknown) { return this.crm.updateCustomer(ctx, id, body); }
  @Delete(":customerId") @RequirePermission("customers.delete") @HttpCode(204) async delete(@RequestCtx() ctx: Ctx, @Param("customerId") id: string) { await this.crm.deleteCustomer(ctx, id); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/leads")
export class LeadController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.crm.listLeads(ctx.organisationId, query); }
  @Post() create(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.crm.createLead(ctx, body); }
  @Post("quick") quick(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.crm.quickLead(ctx, body); }
  @Get(":leadId") get(@RequestCtx() ctx: Ctx, @Param("leadId") id: string) { return this.crm.getLead(ctx.organisationId, id); }
  @Patch(":leadId") update(@RequestCtx() ctx: Ctx, @Param("leadId") id: string, @Body() body: unknown) { return this.crm.updateLead(ctx, id, body); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId")
export class CrmMetadataController {
  constructor(private readonly crm: CrmService) {}
  @Get("members") members(@RequestCtx() ctx: Ctx) { return this.crm.listMembers(ctx.organisationId); }
  @Get("stages") stages(@RequestCtx() ctx: Ctx, @Query("pipelineId") pipelineId?: string) { return this.crm.listStages(ctx.organisationId, pipelineId); }
  @Get("branches") branches(@RequestCtx() ctx: Ctx) { return this.crm.listBranches(ctx.organisationId); }
  @Get("branches/overview") @RequirePermission("settings.manage") branchOverview(@RequestCtx() ctx: Ctx) { return this.crm.branchOverview(ctx.organisationId); }
  @Patch("branches/:branchId") @RequirePermission("settings.manage") updateBranch(@RequestCtx() ctx: Ctx, @Param("branchId") id: string, @Body() body: unknown) { return this.crm.updateBranch(ctx, id, body); }
  @Post("branches") @RequirePermission("settings.manage") createBranch(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.crm.createBranch(ctx, body); }
  @Get("analytics/dashboard") dashboard(@RequestCtx() ctx: Ctx) { return this.crm.dashboard(ctx.organisationId); }
  @Get("settings") settings(@RequestCtx() ctx: Ctx) { return this.crm.getOrganisationSettings(ctx.organisationId); }
  @Patch("settings") @RequirePermission("settings.manage") updateSettings(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.crm.updateOrganisationSettings(ctx, body); }
}

@Controller("public/lead-capture")
export class PublicLeadCaptureController {
  constructor(private readonly crm: CrmService) {}
  @Get(":key")
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  info(@Param("key") key: string) { return this.crm.captureFormInfo(key); }

  @Post(":key")
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  capture(@Param("key") key: string, @Body() body: unknown) { return this.crm.captureWebsiteLead(key, body); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/customers/:customerId/consents")
export class ConsentController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@RequestCtx() ctx: Ctx, @Param("customerId") customerId: string) { return this.crm.listConsents(ctx.organisationId, customerId); }
  @Post() create(@RequestCtx() ctx: Ctx, @Param("customerId") customerId: string, @Body() body: unknown) { return this.crm.recordConsent(ctx, customerId, body); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/tasks")
export class TaskController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.crm.listTasks(ctx.organisationId, query); }
  @Post() create(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.crm.createTask(ctx, body); }
  @Patch(":taskId") update(@RequestCtx() ctx: Ctx, @Param("taskId") id: string, @Body() body: unknown) { return this.crm.updateTask(ctx, id, body); }
}
