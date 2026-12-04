import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Module, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { ADMIN_ROLES, RequireRoles } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { MessagingService } from "./messaging.service.js";

const MARKETING_ROLES = ["OWNER", "ADMIN", "MARKETING_MANAGER"] as const;

@UseGuards(SessionGuard, TenantGuard)
@Controller("organisations/:organisationId")
export class MessagingController {
  constructor(private readonly messaging: MessagingService) {}
  @Get("messaging/channels") channels(@RequestCtx() ctx: Ctx) { return this.messaging.listChannels(ctx.organisationId); }
  @Put("messaging/channels") @RequireRoles(ADMIN_ROLES) saveChannel(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.saveChannel(ctx, body); }
  @Get("messaging/templates") templates(@RequestCtx() ctx: Ctx) { return this.messaging.listTemplates(ctx.organisationId); }
  @Post("messaging/templates") @RequireRoles([...MARKETING_ROLES]) createTemplate(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.createTemplate(ctx, body); }
  @Delete("messaging/templates/:templateId") @RequireRoles([...MARKETING_ROLES]) @HttpCode(204) async archive(@RequestCtx() ctx: Ctx, @Param("templateId") id: string) { await this.messaging.archiveTemplate(ctx, id); }
  @Post("messages") send(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.sendOne(ctx, body); }
  @Get("customers/:customerId/messages") history(@RequestCtx() ctx: Ctx, @Param("customerId") id: string) { return this.messaging.listForCustomer(ctx.organisationId, id); }
  @Get("campaigns") campaigns(@RequestCtx() ctx: Ctx) { return this.messaging.listCampaigns(ctx.organisationId); }
  @Post("campaigns/preview") @HttpCode(200) @RequireRoles([...MARKETING_ROLES]) preview(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.previewAudience(ctx.organisationId, body); }
  @Post("campaigns") @RequireRoles([...MARKETING_ROLES]) start(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.startCampaign(ctx, body); }
}

/** Meta WhatsApp Cloud API webhook (configure the callback URL and verify token in the Meta app dashboard). */
@Controller("webhooks/meta/whatsapp")
export class MetaWebhookController {
  constructor(private readonly messaging: MessagingService) {}

  @Get() verify(@Query("hub.mode") mode: string, @Query("hub.verify_token") token: string, @Query("hub.challenge") challenge: string) {
    const expected = process.env.META_WEBHOOK_VERIFY_TOKEN;
    if (!expected || mode !== "subscribe" || token !== expected) throw new ForbiddenException();
    return challenge;
  }

  /** Signature: X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(META_APP_SECRET, raw request body). */
  @Post() @HttpCode(200) async receive(@Req() req: Request & { rawBody?: Buffer }, @Body() body: unknown) {
    const secret = process.env.META_APP_SECRET;
    const header = req.get("x-hub-signature-256") ?? "";
    if (!secret || !req.rawBody) throw new ForbiddenException();
    const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(req.rawBody).digest("hex")}`);
    const given = Buffer.from(header);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new ForbiddenException();
    await this.messaging.handleWhatsAppWebhook(body as Parameters<MessagingService["handleWhatsAppWebhook"]>[0]);
    return { received: true };
  }
}

@Module({ controllers: [MessagingController, MetaWebhookController], providers: [MessagingService], exports: [MessagingService] })
export class MessagingModule {}
