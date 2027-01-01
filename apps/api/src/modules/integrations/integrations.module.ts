import { BadRequestException, Body, CanActivate, Controller, Delete, ExecutionContext, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, Post, Query, SetMetadata, UnauthorizedException, UseGuards } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Throttle } from "@nestjs/throttler";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { runAsSystem, setDbContext } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { assertFeature } from "../core/features.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequestCtx, type AuthenticatedRequest, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { hashToken } from "../core/tokens.js";
import { decryptSecret, encryptSecret } from "../core/crypto.js";
import { parse } from "../core/validation.js";
import { WEBHOOK_EVENTS, WebhooksService, assertSafeWebhookUrl, newWebhookSecret } from "../core/webhooks.service.js";
import { CrmModule } from "../crm/crm.module.js";
import { CrmService } from "../crm/crm.service.js";

export const API_SCOPES = ["leads:write", "leads:read", "customers:read"] as const;
type Scope = (typeof API_SCOPES)[number];

// ---------- Management (owners/admins, signed-in) ----------

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId/integrations")
export class IntegrationsController {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly webhooks: WebhooksService) {}

  @Get("api-keys") @RequirePermission("integrations.manage")
  listKeys(@RequestCtx() ctx: Ctx) {
    return this.db.client.apiKey.findMany({ where: { organisationId: ctx.organisationId }, orderBy: { createdAt: "desc" }, select: { id: true, name: true, prefix: true, scopes: true, lastUsedAt: true, revokedAt: true, createdAt: true } });
  }

  /** The full key is returned once and never stored: only its SHA-256 hash is kept. */
  @Post("api-keys") @RequirePermission("integrations.manage")
  async createKey(@RequestCtx() ctx: Ctx, @Body() body: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(120), scopes: z.array(z.enum(API_SCOPES)).min(1) }), body);
    const prefix = randomBytes(4).toString("hex");
    const key = `zk_${prefix}_${randomBytes(24).toString("base64url")}`;
    const row = await this.db.client.apiKey.create({ data: { organisationId: ctx.organisationId, name: data.name, prefix, keyHash: hashToken(key), scopes: [...new Set(data.scopes)], createdByUserId: ctx.userId } });
    await this.audit.record(ctx, { action: "api_key.created", objectType: "ApiKey", objectId: row.id, metadata: { scopes: row.scopes } });
    return { id: row.id, name: row.name, prefix, scopes: row.scopes, key };
  }

  @Delete("api-keys/:keyId") @RequirePermission("integrations.manage") @HttpCode(204)
  async revokeKey(@RequestCtx() ctx: Ctx, @Param("keyId") id: string) {
    const r = await this.db.client.apiKey.updateMany({ where: { organisationId: ctx.organisationId, id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (!r.count) throw new NotFoundException();
    await this.audit.record(ctx, { action: "api_key.revoked", objectType: "ApiKey", objectId: id });
  }

  @Get("webhooks") @RequirePermission("integrations.manage")
  listWebhooks(@RequestCtx() ctx: Ctx) {
    return this.db.client.webhookEndpoint.findMany({ where: { organisationId: ctx.organisationId }, orderBy: { createdAt: "desc" }, select: { id: true, url: true, events: true, active: true, lastStatus: true, lastDeliveredAt: true, failureCount: true, createdAt: true } });
  }

  /** The signing secret is returned once; it is stored encrypted for signing deliveries. */
  @Post("webhooks") @RequirePermission("integrations.manage")
  async createWebhook(@RequestCtx() ctx: Ctx, @Body() body: unknown) {
    const data = parse(z.object({ url: z.string().trim().max(500), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1) }), body);
    const url = (await assertSafeWebhookUrl(data.url)).toString();
    const secret = newWebhookSecret();
    const row = await this.db.client.webhookEndpoint.create({ data: { organisationId: ctx.organisationId, url, secretEnc: encryptSecret("webhook-secret", secret), events: [...new Set(data.events)] } });
    await this.audit.record(ctx, { action: "webhook.created", objectType: "WebhookEndpoint", objectId: row.id, metadata: { events: row.events } });
    return { id: row.id, url, events: row.events, secret };
  }

  @Post("webhooks/:webhookId/test") @RequirePermission("integrations.manage") @HttpCode(200)
  async testWebhook(@RequestCtx() ctx: Ctx, @Param("webhookId") id: string) {
    const ep = await this.db.client.webhookEndpoint.findFirst({ where: { organisationId: ctx.organisationId, id } });
    if (!ep) throw new NotFoundException();
    const body = JSON.stringify({ id: `evt_test_${randomBytes(6).toString("hex")}`, type: "test", createdAt: new Date().toISOString(), organisationId: ctx.organisationId, data: { message: "Test delivery from Zyva Connect" } });
    return this.webhooks.deliver(ep.id, ep.url, decryptSecret("webhook-secret", ep.secretEnc), body);
  }

  @Delete("webhooks/:webhookId") @RequirePermission("integrations.manage") @HttpCode(204)
  async deleteWebhook(@RequestCtx() ctx: Ctx, @Param("webhookId") id: string) {
    const r = await this.db.client.webhookEndpoint.deleteMany({ where: { organisationId: ctx.organisationId, id } });
    if (!r.count) throw new NotFoundException();
    await this.audit.record(ctx, { action: "webhook.deleted", objectType: "WebhookEndpoint", objectId: id });
  }
}

// ---------- Open API (API key) ----------

const RequireScope = (scope: Scope) => SetMetadata("apiScope", scope);
type ApiRequest = AuthenticatedRequest & { apiScopes?: string[] };

/** Authenticates `Authorization: Bearer zk_…` keys and checks the route's scope. */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly db: DatabaseService, private readonly reflector: Reflector) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<ApiRequest>();
    const token = /^Bearer\s+(zk_[A-Za-z0-9_-]{20,})$/.exec(req.get("authorization") ?? "")?.[1];
    if (!token) throw new UnauthorizedException("Send an API key: Authorization: Bearer zk_…");
    // System context: the key itself tells us which organisation this is.
    const key = await runAsSystem(() => this.db.client.apiKey.findUnique({ where: { keyHash: hashToken(token) }, include: { organisation: { select: { status: true, featureOverrides: true } } } }));
    if (!key || key.revokedAt || key.organisation.status !== "ACTIVE") throw new UnauthorizedException("Invalid or revoked API key");
    await assertFeature(key.organisationId, key.organisation.featureOverrides, "openApi");
    const scope = this.reflector.get<Scope>("apiScope", context.getHandler());
    if (scope && !key.scopes.includes(scope)) throw new ForbiddenException(`This key does not have the ${scope} scope`);
    req.organisationId = key.organisationId;
    setDbContext({ organisationId: key.organisationId });
    req.apiScopes = key.scopes;
    // Record last use at most once a minute per key.
    if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) void this.db.client.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    return true;
  }
}

@UseGuards(ApiKeyGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
@Controller("public-api/v1")
export class PublicApiController {
  constructor(private readonly crm: CrmService) {}

  /** Create a lead (and its customer if new). Same rules as a "New enquiry": dedupe by phone/email, automation runs. */
  @Post("leads") @RequireScope("leads:write")
  async createLead(@RequestCtx() ctx: Ctx, @Body() body: unknown) {
    if (!body || typeof body !== "object") throw new BadRequestException("Send a JSON body");
    const result = await this.crm.quickLead({ organisationId: ctx.organisationId, userId: null }, { source: "API integration", ...(body as object) });
    return { leadId: result.lead.id, customerId: result.customer.id, existingCustomer: result.existingCustomer, status: result.lead.status };
  }

  @Get("leads") @RequireScope("leads:read")
  leads(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.crm.listLeads(ctx.organisationId, query); }

  @Get("customers") @RequireScope("customers:read")
  customers(@RequestCtx() ctx: Ctx, @Query() query: Record<string, string>) { return this.crm.listCustomers(ctx.organisationId, query); }
}

@Module({ imports: [CrmModule], controllers: [IntegrationsController, PublicApiController], providers: [ApiKeyGuard] })
export class IntegrationsModule {}
