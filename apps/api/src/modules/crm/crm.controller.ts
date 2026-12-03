import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { Throttle, ThrottlerGuard } from "@nestjs/throttler";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { ADMIN_ROLES, RequireRoles } from "../core/roles.decorator.js";
import type { AuthenticatedRequest } from "../core/request-context.js";
import { CrmService } from "./crm.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/customers")
export class CustomerController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@Req() req: AuthenticatedRequest, @Query() query: Record<string, string>) { return this.crm.listCustomers(req.organisationId!, query); }
  @Post() create(@Req() req: AuthenticatedRequest, @Body() body: unknown) { return this.crm.createCustomer(req.organisationId!, body); }
  @Get(":customerId") get(@Req() req: AuthenticatedRequest, @Param("customerId") id: string) { return this.crm.getCustomer(req.organisationId!, id); }
  @Patch(":customerId") update(@Req() req: AuthenticatedRequest, @Param("customerId") id: string, @Body() body: unknown) { return this.crm.updateCustomer(req.organisationId!, id, body); }
  @Delete(":customerId") @RequireRoles(ADMIN_ROLES) @HttpCode(204) async delete(@Req() req: AuthenticatedRequest, @Param("customerId") id: string) { await this.crm.deleteCustomer(req.organisationId!, id); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/leads")
export class LeadController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@Req() req: AuthenticatedRequest, @Query() query: Record<string, string>) { return this.crm.listLeads(req.organisationId!, query); }
  @Post() create(@Req() req: AuthenticatedRequest, @Body() body: unknown) { return this.crm.createLead(req.organisationId!, body); }
  @Get(":leadId") get(@Req() req: AuthenticatedRequest, @Param("leadId") id: string) { return this.crm.getLead(req.organisationId!, id); }
  @Patch(":leadId") update(@Req() req: AuthenticatedRequest, @Param("leadId") id: string, @Body() body: unknown) { return this.crm.updateLead(req.organisationId!, id, body); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId")
export class CrmMetadataController {
  constructor(private readonly crm: CrmService) {}
  @Get("members") members(@Req() req: AuthenticatedRequest) { return this.crm.listMembers(req.organisationId!); }
  @Get("stages") stages(@Req() req: AuthenticatedRequest) { return this.crm.listStages(req.organisationId!); }
  @Get("branches") branches(@Req() req: AuthenticatedRequest) { return this.crm.listBranches(req.organisationId!); }
  @Post("branches") @RequireRoles(ADMIN_ROLES) createBranch(@Req() req: AuthenticatedRequest, @Body() body: unknown) { return this.crm.createBranch(req.organisationId!, body); }
  @Get("analytics/dashboard") dashboard(@Req() req: AuthenticatedRequest) { return this.crm.dashboard(req.organisationId!); }
  @Get("settings") settings(@Req() req: AuthenticatedRequest) { return this.crm.getOrganisationSettings(req.organisationId!); }
  @Patch("settings") @RequireRoles(ADMIN_ROLES) updateSettings(@Req() req: AuthenticatedRequest, @Body() body: unknown) { return this.crm.updateOrganisationSettings(req.organisationId!, body); }
}

@UseGuards(ThrottlerGuard)
@Controller("public/lead-capture")
export class PublicLeadCaptureController {
  constructor(private readonly crm: CrmService) {}
  @Post(":key")
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  capture(@Param("key") key: string, @Body() body: unknown) { return this.crm.captureWebsiteLead(key, body); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/customers/:customerId/consents")
export class ConsentController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@Req() req: AuthenticatedRequest, @Param("customerId") customerId: string) { return this.crm.listConsents(req.organisationId!, customerId); }
  @Post() create(@Req() req: AuthenticatedRequest, @Param("customerId") customerId: string, @Body() body: unknown) { return this.crm.recordConsent(req.organisationId!, customerId, body); }
}

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/tasks")
export class TaskController {
  constructor(private readonly crm: CrmService) {}
  @Get() list(@Req() req: AuthenticatedRequest, @Query() query: Record<string, string>) { return this.crm.listTasks(req.organisationId!, query); }
  @Post() create(@Req() req: AuthenticatedRequest, @Body() body: unknown) { return this.crm.createTask(req.organisationId!, body); }
  @Patch(":taskId") update(@Req() req: AuthenticatedRequest, @Param("taskId") id: string, @Body() body: unknown) { return this.crm.updateTask(req.organisationId!, id, body); }
}
