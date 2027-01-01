import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpStatus, Param, Patch, Post, Req, Res, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { AuthService } from "./auth.service.js";
import { SessionGuard } from "../core/session.guard.js";
import type { AuthenticatedRequest } from "../core/request-context.js";
import { clientIp } from "../core/throttle.js";

function withSessionCookie<T extends { token: string }>(response: Response, result: T) {
  response.cookie("zyva_session", result.token, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/",
    maxAge: 1000 * 60 * 60 * 24 * 14,
  });
  const { token: _token, ...publicResult } = result;
  return publicResult;
}

export const sessionInfo = (request: Request) => ({ userAgent: request.get("user-agent"), ip: clientIp(request) });

@Controller("auth")
@Throttle({ default: { limit: 60, ttl: 60_000 } })
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post("register")
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  register(@Body() body: unknown) { return this.auth.register(body); }

  @Post("verify-email")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  verifyEmail(@Body() body: unknown) { return this.auth.verifyEmail(body); }

  @Post("resend-verification")
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  resendVerification(@Body() body: unknown) { return this.auth.resendVerification(body); }

  @Post("forgot-password")
  @HttpCode(HttpStatus.ACCEPTED)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  requestPasswordReset(@Body() body: unknown) { return this.auth.requestPasswordReset(body); }

  @Post("reset-password")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  resetPassword(@Body() body: unknown) { return this.auth.resetPassword(body); }

  @Post("login")
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const result = await this.auth.login(body, sessionInfo(request));
    if (!("token" in result)) return result; // no session yet; client must call /auth/mfa/verify
    return withSessionCookie(response, result);
  }

  @Post("mfa/verify")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async verifyMfa(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return withSessionCookie(response, await this.auth.verifyMfaLogin(body, sessionInfo(request)));
  }

  @Post("mfa/setup")
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionGuard)
  setupMfa(@Req() request: AuthenticatedRequest) { return this.auth.setupMfa(request.userId!); }

  @Post("mfa/enable")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseGuards(SessionGuard)
  enableMfa(@Req() request: AuthenticatedRequest, @Body() body: unknown) { return this.auth.enableMfa(request.userId!, request.sessionId!, body); }

  @Post("mfa/disable")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseGuards(SessionGuard)
  disableMfa(@Req() request: AuthenticatedRequest, @Body() body: unknown) { return this.auth.disableMfa(request.userId!, request.sessionId!, body); }

  @Post("change-password")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UseGuards(SessionGuard)
  changePassword(@Req() request: AuthenticatedRequest, @Body() body: unknown) { return this.auth.changePassword(request.userId!, request.sessionId!, body); }

  @Get("sessions")
  @UseGuards(SessionGuard)
  sessions(@Req() request: AuthenticatedRequest) { return this.auth.listSessions(request.userId!, request.sessionId!); }

  @Post("sessions/revoke-others")
  @HttpCode(HttpStatus.OK)
  @UseGuards(SessionGuard)
  revokeOtherSessions(@Req() request: AuthenticatedRequest) { return this.auth.revokeOtherSessions(request.userId!, request.sessionId!); }

  @Delete("sessions/:id")
  @UseGuards(SessionGuard)
  revokeSession(@Req() request: AuthenticatedRequest, @Param("id") id: string) { return this.auth.revokeSession(request.userId!, request.sessionId!, id); }

  @Post("logout")
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    await this.auth.logout(request.cookies?.zyva_session);
    response.clearCookie("zyva_session", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/" });
  }

  @Get("me")
  @UseGuards(SessionGuard)
  current(@Req() request: AuthenticatedRequest) { return this.auth.current(request.userId!, request.accessGrant); }

  /** The signed-in person's own name. A platform admin switched into an organisation can't change it from there. */
  @Patch("me")
  @UseGuards(SessionGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  updateProfile(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    if (request.accessGrant) throw new ForbiddenException("Change your profile from your own account, not while supporting an organisation");
    return this.auth.updateProfile(request.userId!, body);
  }

  /** Every organisation the signed-in person belongs to, with their role and access in each. */
  @Get("me/organisations")
  @UseGuards(SessionGuard)
  organisations(@Req() request: AuthenticatedRequest) { return this.auth.myOrganisations(request.userId!); }
}
