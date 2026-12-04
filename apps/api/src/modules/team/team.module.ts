import { Body, Controller, Delete, Get, HttpCode, Module, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { Throttle, ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { AuthModule } from "../auth/auth.module.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { TeamService } from "./team.service.js";

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId")
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @Get("access") access(@RequestCtx() ctx: Ctx) { return this.team.access(ctx); }
  @Get("team") overview(@RequestCtx() ctx: Ctx) { return this.team.overview(ctx); }

  @Post("team/members") @RequirePermission("team.manage") invite(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.team.invite(ctx, body); }
  @Post("team/members/:membershipId/resend-invite") @RequirePermission("team.manage") @HttpCode(200) resend(@RequestCtx() ctx: Ctx, @Param("membershipId") id: string) { return this.team.resendInvite(ctx, id); }
  @Patch("team/members/:membershipId") @RequirePermission("team.manage") updateMember(@RequestCtx() ctx: Ctx, @Param("membershipId") id: string, @Body() body: unknown) { return this.team.updateMember(ctx, id, body); }
  @Delete("team/members/:membershipId") @RequirePermission("team.manage") @HttpCode(204) async removeMember(@RequestCtx() ctx: Ctx, @Param("membershipId") id: string) { await this.team.removeMember(ctx, id); }

  @Post("team/roles") @RequirePermission("owner") createRole(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.team.createRole(ctx, body); }
  @Patch("team/roles/:roleId") @RequirePermission("owner") updateRole(@RequestCtx() ctx: Ctx, @Param("roleId") id: string, @Body() body: unknown) { return this.team.updateRole(ctx, id, body); }
  @Delete("team/roles/:roleId") @RequirePermission("owner") @HttpCode(204) async deleteRole(@RequestCtx() ctx: Ctx, @Param("roleId") id: string) { await this.team.deleteRole(ctx, id); }

  @Post("team/categories") @RequirePermission("team.manage") createCategory(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.team.createCategory(ctx, body); }
  @Patch("team/categories/:categoryId") @RequirePermission("team.manage") updateCategory(@RequestCtx() ctx: Ctx, @Param("categoryId") id: string, @Body() body: unknown) { return this.team.updateCategory(ctx, id, body); }
  @Delete("team/categories/:categoryId") @RequirePermission("team.manage") @HttpCode(204) async deleteCategory(@RequestCtx() ctx: Ctx, @Param("categoryId") id: string) { await this.team.deleteCategory(ctx, id); }

  @Post("team/shifts") @RequirePermission("team.manage") createShift(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.team.createShift(ctx, body); }
  @Patch("team/shifts/:shiftId") @RequirePermission("team.manage") updateShift(@RequestCtx() ctx: Ctx, @Param("shiftId") id: string, @Body() body: unknown) { return this.team.updateShift(ctx, id, body); }
  @Delete("team/shifts/:shiftId") @RequirePermission("team.manage") @HttpCode(204) async deleteShift(@RequestCtx() ctx: Ctx, @Param("shiftId") id: string) { await this.team.deleteShift(ctx, id); }
}

/** Public: the invitation token in the emailed link is the credential. */
@Controller("invitations")
@UseGuards(ThrottlerGuard)
export class InvitationController {
  constructor(private readonly team: TeamService) {}

  @Post("lookup") @HttpCode(200) @Throttle({ default: { limit: 20, ttl: 60_000 } }) lookup(@Body() body: unknown) { return this.team.lookupInvitation(body); }
  @Post("accept") @HttpCode(200) @Throttle({ default: { limit: 10, ttl: 60_000 } }) accept(@Body() body: unknown) { return this.team.acceptInvitation(body); }
}

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 60 }]), AuthModule],
  controllers: [TeamController, InvitationController],
  providers: [TeamService],
})
export class TeamModule {}
