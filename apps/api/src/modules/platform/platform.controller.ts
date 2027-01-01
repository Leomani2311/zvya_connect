import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Module, Param, ParseIntPipe, Patch, Post, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Request, Response } from "express";
import { AuthModule } from "../auth/auth.module.js";
import { AuthService } from "../auth/auth.service.js";
import { hashToken } from "../core/tokens.js";
import { DatabaseService } from "../core/database.service.js";
import { runAsSystem } from "@zyva/database";
import { ADMIN_COOKIE, ADMIN_COOKIE_PATH, idleMinutes, RequirePlatform } from "./platform-access.js";
import { PlatformAdminsService } from "./platform-admins.service.js";
import { recordPlatformAudit } from "./platform-audit.js";
import { assertAdminNetwork, PlatformGuard, type PlatformRequest } from "./platform.guard.js";
import { PlatformService, type Admin } from "./platform.service.js";
import { PlatformTemplatesService } from "./platform-templates.service.js";
import { PlatformOrganisationsService } from "./platform-organisations.service.js";
import { PlatformCatalogueService } from "./platform-catalogue.service.js";
import { PlatformSubscriptionsService } from "./platform-subscriptions.service.js";
import { PlatformStorefrontService } from "./platform-storefront.service.js";

const secure = () => process.env.NODE_ENV === "production";
/** Browser-session cookie (no maxAge): closing the browser ends it; the server also expires it. */
const adminCookie = { httpOnly: true, sameSite: "strict" as const, path: ADMIN_COOKIE_PATH };
const info = (request: Request, ip: string) => ({ userAgent: request.get("user-agent"), ip });

function admin(request: PlatformRequest): Admin {
  const p = request.platform!;
  return { userId: p.userId, superAdmin: p.superAdmin, permissions: p.permissions, organisationIds: p.organisationIds, ip: p.ip, userAgent: request.get("user-agent") ?? null };
}

/** Admin console sign-in: password, then a second factor that is always required (set up here if needed). */
@Controller("platform/auth")
@Throttle({ default: { limit: 10, ttl: 60_000 } })
export class PlatformAuthController {
  constructor(private readonly auth: AuthService, private readonly db: DatabaseService, private readonly team: PlatformAdminsService) {}

  // Accepting an invitation to the admin team: the link is the credential (no session yet).
  @Get("invitation")
  invitation(@Query("token") token: string, @Req() request: Request) {
    assertAdminNetwork(request);
    return this.team.invitation(token);
  }

  @Post("invitation/accept") @HttpCode(HttpStatus.OK) @Throttle({ default: { limit: 5, ttl: 60_000 } })
  acceptInvitation(@Body() body: unknown, @Req() request: Request) {
    const ip = assertAdminNetwork(request);
    return this.team.acceptInvitation(body, info(request, ip));
  }

  @Post("login") @HttpCode(HttpStatus.OK) @Throttle({ default: { limit: 5, ttl: 60_000 } })
  login(@Body() body: unknown, @Req() request: Request) {
    const ip = assertAdminNetwork(request);
    return this.auth.login(body, info(request, ip), true);
  }

  @Post("mfa/setup") @HttpCode(HttpStatus.OK)
  setupMfa(@Body() body: unknown, @Req() request: Request) {
    assertAdminNetwork(request);
    return this.auth.platformMfaSetup(body);
  }

  @Post("mfa/enable") @HttpCode(HttpStatus.OK)
  async enableMfa(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const ip = assertAdminNetwork(request);
    const { token, ...result } = await this.auth.platformMfaEnable(body, info(request, ip));
    response.cookie(ADMIN_COOKIE, token, { ...adminCookie, secure: secure() });
    return result;
  }

  @Post("mfa/verify") @HttpCode(HttpStatus.OK)
  async verify(@Body() body: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const ip = assertAdminNetwork(request);
    const { token, ...result } = await this.auth.verifyMfaLogin(body, info(request, ip), true);
    response.cookie(ADMIN_COOKIE, token, { ...adminCookie, secure: secure() });
    return result;
  }

  @Post("logout") @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const token = request.cookies?.[ADMIN_COOKIE] as string | undefined;
    if (token) {
      const session = await runAsSystem(() => this.db.client.session.findUnique({ where: { tokenHash: hashToken(token) }, select: { id: true, userId: true, platform: true } }));
      if (session?.platform) {
        await runAsSystem(() => this.db.client.session.deleteMany({ where: { id: session.id } }));
        await recordPlatformAudit({ userId: session.userId, ip: request.ip ?? null, userAgent: request.get("user-agent") ?? null }, { action: "platform.signed_out", targetType: "User", targetId: session.userId });
      }
    }
    response.clearCookie(ADMIN_COOKIE, { ...adminCookie, secure: secure() });
  }

  // Every console page asks who is signed in: a session-guarded read, so the console's usual
  // limit applies rather than the sign-in limit above.
  @Get("me") @UseGuards(PlatformGuard) @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async me(@Req() request: PlatformRequest) {
    const p = request.platform!;
    const user = await this.db.client.user.findUniqueOrThrow({ where: { id: p.userId }, select: { id: true, fullName: true, email: true } });
    return {
      user, superAdmin: p.superAdmin, permissions: p.permissions,
      // A limited admin's organisations (null: all) and when their access ends (null: never).
      scope: { organisationIds: p.organisationIds, accessExpiresAt: p.accessExpiresAt },
      session: { expiresAt: p.expiresAt, idleMinutes: idleMinutes() },
    };
  }
}

@Controller("platform")
@UseGuards(PlatformGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
export class PlatformController {
  constructor(private readonly platform: PlatformService, private readonly admins: PlatformAdminsService, private readonly templates: PlatformTemplatesService, private readonly organisations: PlatformOrganisationsService, private readonly catalogue: PlatformCatalogueService, private readonly subscriptions: PlatformSubscriptionsService, private readonly storefront: PlatformStorefrontService) {}

  @Get("dashboard") dashboard(@Req() r: PlatformRequest) { return this.platform.dashboard(admin(r)); }
  @Get("health") @RequirePlatform("system.view") health() { return this.platform.health(); }

  // Organisations
  @Get("tenants") @RequirePlatform("tenants.view") tenants(@Req() r: PlatformRequest, @Query() query: Record<string, string>) { return this.platform.listTenants(admin(r), query); }
  // Before tenants/:id, so these paths are not read as an id.
  @Get("tenants/filters") @RequirePlatform("tenants.view") tenantFilters(@Req() r: PlatformRequest) { return this.platform.tenantFilterOptions(admin(r)); }
  @Get("tenants/export") @RequirePlatform("exports.run") @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async exportTenants(@Req() r: PlatformRequest, @Query() query: Record<string, string>, @Res({ passthrough: true }) response: Response) {
    const csv = await this.organisations.exportCsv(admin(r), query);
    response.setHeader("content-type", "text/csv; charset=utf-8");
    response.setHeader("content-disposition", `attachment; filename="organisations-${new Date().toISOString().slice(0, 10)}.csv"`);
    response.setHeader("cache-control", "no-store");
    return csv;
  }
  @Post("tenants/bulk") @HttpCode(HttpStatus.OK) @RequirePlatform("tenants.manage") @Throttle({ default: { limit: 10, ttl: 60_000 } }) bulkTenants(@Req() r: PlatformRequest, @Body() body: unknown) { return this.organisations.bulk(admin(r), body); }
  @Get("tenants/:id/subscription") @RequirePlatform("tenants.view") subscription(@Req() r: PlatformRequest, @Param("id") id: string) { return this.subscriptions.get(admin(r), id); }
  @Post("tenants/:id/subscription") @RequirePlatform("tenants.manage") @Throttle({ default: { limit: 20, ttl: 60_000 } }) startSubscription(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.subscriptions.start(admin(r), id, body); }
  @Post("tenants/:id/subscription/cancel") @HttpCode(HttpStatus.OK) @RequirePlatform("tenants.manage") cancelSubscription(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.subscriptions.cancel(admin(r), id, body); }
  @Post("tenants/:id/payments/:orderId/refunds") @RequirePlatform("payments.refund") @Throttle({ default: { limit: 10, ttl: 60_000 } }) refundPayment(@Req() r: PlatformRequest, @Param("id") id: string, @Param("orderId") orderId: string, @Body() body: unknown) { return this.subscriptions.refund(admin(r), id, orderId, body); }
  @Post("tenants/:id/refunds/:refundId/check") @HttpCode(HttpStatus.OK) @RequirePlatform("payments.refund") @Throttle({ default: { limit: 20, ttl: 60_000 } }) checkRefund(@Req() r: PlatformRequest, @Param("id") id: string, @Param("refundId") refundId: string) { return this.subscriptions.checkRefund(admin(r), id, refundId); }
  @Get("tenants/:id/credit-notes/:creditNoteId") @RequirePlatform("tenants.view") tenantCreditNote(@Req() r: PlatformRequest, @Param("id") id: string, @Param("creditNoteId") creditNoteId: string) { return this.subscriptions.creditNote(admin(r), id, creditNoteId); }
  @Post("tenants/:id/subscription/payments") @RequirePlatform("payments.record") @Throttle({ default: { limit: 20, ttl: 60_000 } }) recordPayment(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.subscriptions.recordPayment(admin(r), id, body); }
  @Post("tenants/:id/subscription/items") @RequirePlatform("tenants.manage") addSubscriptionItem(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.subscriptions.addItem(admin(r), id, body); }
  @Post("tenants/:id/subscription/items/:subscriptionItemId/remove") @HttpCode(HttpStatus.OK) @RequirePlatform("tenants.manage") removeSubscriptionItem(@Req() r: PlatformRequest, @Param("id") id: string, @Param("subscriptionItemId") itemId: string, @Body() body: unknown) { return this.subscriptions.removeItem(admin(r), id, itemId, body); }
  @Get("storefront") @RequirePlatform("plans.manage") storefrontConfig() { return this.storefront.get(); }
  @Get("billing/seller") @RequirePlatform("settings.manage") invoiceSeller() { return this.storefront.seller(); }
  @Put("billing/seller") @RequirePlatform("settings.manage") saveInvoiceSeller(@Req() r: PlatformRequest, @Body() body: unknown) { return this.storefront.saveSeller(admin(r), body); }
  @Get("tenants/:id/invoices/:invoiceId") @RequirePlatform("tenants.view") tenantInvoice(@Req() r: PlatformRequest, @Param("id") id: string, @Param("invoiceId") invoiceId: string) { return this.subscriptions.invoice(admin(r), id, invoiceId); }
  @Post("tenants/:id/invoices/issue") @HttpCode(HttpStatus.OK) @RequirePlatform("payments.record") issueMissingInvoices(@Req() r: PlatformRequest, @Param("id") id: string) { return this.subscriptions.issueMissingInvoices(admin(r), id); }
  @Put("storefront") @RequirePlatform("plans.manage") saveStorefront(@Req() r: PlatformRequest, @Body() body: unknown) { return this.storefront.save(admin(r), body); }
  @Get("entitlements/registry") @RequirePlatform("tenants.view") entitlementRegistry() { return this.organisations.registry(); }
  @Post("tenants/:id/limit-overrides") @RequirePlatform("tenants.manage") @Throttle({ default: { limit: 20, ttl: 60_000 } }) addLimitOverride(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.organisations.addLimitOverride(admin(r), id, body); }
  @Post("tenants/:id/limit-overrides/:overrideId/revoke") @HttpCode(HttpStatus.OK) @RequirePlatform("tenants.manage") revokeLimitOverride(@Req() r: PlatformRequest, @Param("id") id: string, @Param("overrideId") overrideId: string, @Body() body: unknown) { return this.organisations.revokeLimitOverride(admin(r), id, overrideId, body); }
  @Get("tenants/:id/timeline") @RequirePlatform("tenants.view") timeline(@Req() r: PlatformRequest, @Param("id") id: string, @Query() query: Record<string, string>) { return this.organisations.timeline(admin(r), id, query); }
  @Post("tenants/:id/notes") @RequirePlatform("tenants.view") addNote(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.organisations.addNote(admin(r), id, body); }
  @Patch("tenants/:id/notes/:noteId") @RequirePlatform("tenants.view") updateNote(@Req() r: PlatformRequest, @Param("id") id: string, @Param("noteId") noteId: string, @Body() body: unknown) { return this.organisations.updateNote(admin(r), id, noteId, body); }
  @Delete("tenants/:id/notes/:noteId") @HttpCode(HttpStatus.NO_CONTENT) @RequirePlatform("tenants.view") async deleteNote(@Req() r: PlatformRequest, @Param("id") id: string, @Param("noteId") noteId: string) { await this.organisations.deleteNote(admin(r), id, noteId); }
  @Get("tenants/:id") @RequirePlatform("tenants.view") tenant(@Req() r: PlatformRequest, @Param("id") id: string) { return this.platform.tenant(admin(r), id); }
  @Post("tenants") @RequirePlatform("tenants.manage") createTenant(@Req() r: PlatformRequest, @Body() body: unknown) { return this.platform.createTenant(admin(r), body); }
  @Patch("tenants/:id") @RequirePlatform("tenants.manage") updateTenant(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.platform.updateTenant(admin(r), id, body); }

  /** Switch into an organisation: sets the workspace session cookie for the limited access. */
  @Post("tenants/:id/access") @RequirePlatform("tenants.enter") @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async enter(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const { token, ...result } = await this.platform.enterTenant(admin(r), id, body);
    response.cookie("zyva_session", token, { httpOnly: true, secure: secure(), sameSite: "lax", path: "/", maxAge: result.expiresAt.getTime() - Date.now() });
    return result;
  }
  @Post("tenants/:id/access/:grantId/end") @HttpCode(HttpStatus.OK) @RequirePlatform("tenants.enter")
  endAccess(@Req() r: PlatformRequest, @Param("id") id: string, @Param("grantId") grantId: string) { return this.platform.endAccess(admin(r), id, grantId); }

  // Users
  @Get("users") @RequirePlatform("users.view") users(@Req() r: PlatformRequest, @Query() query: Record<string, string>) { return this.platform.listUsers(admin(r), query); }
  @Get("users/:id") @RequirePlatform("users.view") user(@Req() r: PlatformRequest, @Param("id") id: string) { return this.platform.user(admin(r), id); }
  @Post("users/:id/:action") @HttpCode(HttpStatus.OK) @RequirePlatform("users.manage")
  userAction(@Req() r: PlatformRequest, @Param("id") id: string, @Param("action") action: string) { return this.platform.userAction(admin(r), id, action); }

  // Platform admins and roles (super admins only)
  @Get("admins") @RequirePlatform("admins.manage") adminsOverview(@Req() r: PlatformRequest) { return this.admins.overview(admin(r)); }
  @Post("admins") @RequirePlatform("admins.manage") addAdmin(@Req() r: PlatformRequest, @Body() body: unknown) { return this.admins.create(admin(r), body); }
  @Patch("admins/:id") @RequirePlatform("admins.manage") updateAdmin(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.admins.update(admin(r), id, body); }
  @Delete("admins/:id") @HttpCode(HttpStatus.NO_CONTENT) @RequirePlatform("admins.manage") async removeAdmin(@Req() r: PlatformRequest, @Param("id") id: string) { await this.admins.remove(admin(r), id); }
  @Post("admin-invitations") @RequirePlatform("admins.manage") @Throttle({ default: { limit: 20, ttl: 60_000 } }) invite(@Req() r: PlatformRequest, @Body() body: unknown) { return this.admins.invite(admin(r), body); }
  @Delete("admin-invitations/:id") @HttpCode(HttpStatus.NO_CONTENT) @RequirePlatform("admins.manage") async revokeInvite(@Req() r: PlatformRequest, @Param("id") id: string) { await this.admins.revokeInvitation(admin(r), id); }
  @Post("roles") @RequirePlatform("super") createRole(@Req() r: PlatformRequest, @Body() body: unknown) { return this.admins.createRole(admin(r), body); }
  @Patch("roles/:id") @RequirePlatform("super") updateRole(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.admins.updateRole(admin(r), id, body); }
  @Delete("roles/:id") @HttpCode(HttpStatus.NO_CONTENT) @RequirePlatform("super") async deleteRole(@Req() r: PlatformRequest, @Param("id") id: string) { await this.admins.deleteRole(admin(r), id); }

  // Plans and platform settings
  @Get("settings") @RequirePlatform("tenants.view") settings() { return this.platform.settings(); }
  @Patch("settings") @RequirePlatform("settings.manage") updateSettings(@Req() r: PlatformRequest, @Body() body: unknown) { return this.platform.updateSettings(admin(r), body); }
  // Commercial catalogue (nothing is sold from it before subscriptions)
  @Get("catalogue/items") @RequirePlatform("plans.manage") catalogueItems(@Query() query: Record<string, string>) { return this.catalogue.list(query); }
  @Get("catalogue/items/:id") @RequirePlatform("plans.manage") catalogueItem(@Param("id") id: string) { return this.catalogue.item(id); }
  @Post("catalogue/items") @RequirePlatform("plans.manage") createCatalogueItem(@Req() r: PlatformRequest, @Body() body: unknown) { return this.catalogue.create(admin(r), body); }
  @Patch("catalogue/items/:id") @RequirePlatform("plans.manage") updateCatalogueItem(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.catalogue.update(admin(r), id, body); }
  @Post("catalogue/items/:id/versions") @RequirePlatform("plans.manage") newCatalogueVersion(@Req() r: PlatformRequest, @Param("id") id: string) { return this.catalogue.newVersion(admin(r), id); }
  @Put("catalogue/items/:id/versions/:versionId") @RequirePlatform("plans.manage") saveCatalogueDraft(@Req() r: PlatformRequest, @Param("id") id: string, @Param("versionId") versionId: string, @Body() body: unknown) { return this.catalogue.saveDraft(admin(r), id, versionId, body); }
  @Post("catalogue/items/:id/versions/:versionId/publish") @HttpCode(HttpStatus.OK) @RequirePlatform("plans.manage") publishCatalogueVersion(@Req() r: PlatformRequest, @Param("id") id: string, @Param("versionId") versionId: string) { return this.catalogue.publish(admin(r), id, versionId); }
  @Post("catalogue/items/:id/prices") @RequirePlatform("plans.manage") addCataloguePrice(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.catalogue.addPrice(admin(r), id, body); }
  @Delete("catalogue/items/:id/prices/:priceId") @RequirePlatform("plans.manage") removeCataloguePrice(@Req() r: PlatformRequest, @Param("id") id: string, @Param("priceId") priceId: string) { return this.catalogue.removePrice(admin(r), id, priceId); }
  @Get("catalogue/discounts") @RequirePlatform("plans.manage") discounts() { return this.catalogue.discounts(); }
  @Post("catalogue/discounts") @RequirePlatform("plans.manage") createDiscount(@Req() r: PlatformRequest, @Body() body: unknown) { return this.catalogue.createDiscount(admin(r), body); }
  @Patch("catalogue/discounts/:id") @RequirePlatform("plans.manage") updateDiscount(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.catalogue.updateDiscount(admin(r), id, body); }
  @Post("plans") @RequirePlatform("plans.manage") createPlan(@Req() r: PlatformRequest, @Body() body: unknown) { return this.platform.createPlan(admin(r), body); }
  @Patch("plans/:id") @RequirePlatform("plans.manage") updatePlan(@Req() r: PlatformRequest, @Param("id") id: string, @Body() body: unknown) { return this.platform.updatePlan(admin(r), id, body); }

  // Business templates: directory, sizes, modules, templates and versions
  @Get("catalog") @RequirePlatform("templates.manage") catalog() { return this.templates.overview(); }
  @Put("catalog/industries/:key") @RequirePlatform("templates.manage") saveIndustry(@Req() r: PlatformRequest, @Param("key") key: string, @Body() body: unknown) { return this.templates.saveIndustry(admin(r), key, body); }
  @Put("catalog/categories/:key") @RequirePlatform("templates.manage") saveCategory(@Req() r: PlatformRequest, @Param("key") key: string, @Body() body: unknown) { return this.templates.saveCategory(admin(r), key, body); }
  @Patch("catalog/sizes/:size") @RequirePlatform("templates.manage") updateSize(@Req() r: PlatformRequest, @Param("size") size: string, @Body() body: unknown) { return this.templates.updateSize(admin(r), size, body); }
  @Patch("catalog/modules/:key") @RequirePlatform("templates.manage") updateModule(@Req() r: PlatformRequest, @Param("key") key: string, @Body() body: unknown) { return this.templates.updateModule(admin(r), key, body); }
  @Post("templates") @RequirePlatform("templates.manage") createTemplate(@Req() r: PlatformRequest, @Body() body: unknown) { return this.templates.createTemplate(admin(r), body); }
  @Patch("templates/:key") @RequirePlatform("templates.manage") updateTemplate(@Req() r: PlatformRequest, @Param("key") key: string, @Body() body: unknown) { return this.templates.updateTemplate(admin(r), key, body); }
  @Post("templates/:key/versions") @RequirePlatform("templates.manage") createVersion(@Req() r: PlatformRequest, @Param("key") key: string, @Body() body: unknown) { return this.templates.createVersion(admin(r), key, body); }
  @Get("templates/:key/versions/:version") @RequirePlatform("templates.manage") version(@Param("key") key: string, @Param("version", ParseIntPipe) version: number) { return this.templates.version(key, version); }
  @Put("templates/:key/versions/:version") @RequirePlatform("templates.manage") updateVersion(@Req() r: PlatformRequest, @Param("key") key: string, @Param("version", ParseIntPipe) version: number, @Body() body: unknown) { return this.templates.updateVersion(admin(r), key, version, body); }
  @Delete("templates/:key/versions/:version") @HttpCode(HttpStatus.NO_CONTENT) @RequirePlatform("templates.manage") async deleteVersion(@Req() r: PlatformRequest, @Param("key") key: string, @Param("version", ParseIntPipe) version: number) { await this.templates.deleteVersion(admin(r), key, version); }
  @Post("templates/:key/versions/:version/preview") @HttpCode(HttpStatus.OK) @RequirePlatform("templates.manage") preview(@Param("key") key: string, @Param("version", ParseIntPipe) version: number, @Body() body: unknown) { return this.templates.preview(key, version, body); }
  @Post("templates/:key/versions/:version/publish") @HttpCode(HttpStatus.OK) @RequirePlatform("templates.manage") publish(@Req() r: PlatformRequest, @Param("key") key: string, @Param("version", ParseIntPipe) version: number) { return this.templates.publish(admin(r), key, version); }

  // Audit
  @Get("audit") @RequirePlatform("audit.view") audit(@Query() query: Record<string, string>) { return this.platform.auditLog(query); }
  @Get("logins") @RequirePlatform("audit.view") logins(@Query() query: Record<string, string>) { return this.platform.logins(query); }
}

@Module({
  imports: [AuthModule],
  controllers: [PlatformAuthController, PlatformController],
  providers: [PlatformService, PlatformAdminsService, PlatformTemplatesService, PlatformOrganisationsService, PlatformCatalogueService, PlatformSubscriptionsService, PlatformStorefrontService, PlatformGuard],
})
export class PlatformModule {}
