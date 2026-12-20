import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { RequireFeature } from "../core/features.js";
import { AppointmentsService } from "./appointments.service.js";

@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("appointments")
@Controller("organisations/:organisationId/appointments")
export class AppointmentsController {
  constructor(private readonly appointments: AppointmentsService) {}
  @Get() list(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.appointments.list(ctx.organisationId, query); }
  @Get("availability") availability(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.appointments.availability(ctx.organisationId, query); }
  @Post() create(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.appointments.create(ctx, body); }
  @Patch(":appointmentId") update(@RequestCtx() ctx: Ctx, @Param("appointmentId") id: string, @Body() body: unknown) { return this.appointments.update(ctx, id, body); }
}
