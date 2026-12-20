import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Module, Param, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request } from "express";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequireFeature } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { SkipThrottle } from "@nestjs/throttler";
import { MessagingService } from "./messaging.service.js";


@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("messaging")
@Controller("organisations/:organisationId")
export class MessagingController {
  constructor(private readonly messaging: MessagingService) {}
  @Get("messaging/channels") channels(@RequestCtx() ctx: Ctx) { return this.messaging.listChannels(ctx.organisationId); }
  @Put("messaging/channels") @RequirePermission("integrations.manage") saveChannel(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.saveChannel(ctx, body); }
  @Get("messaging/templates") templates(@RequestCtx() ctx: Ctx) { return this.messaging.listTemplates(ctx.organisationId); }
  @Post("messaging/templates") @RequirePermission("campaigns.manage") createTemplate(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.createTemplate(ctx, body); }
  @Delete("messaging/templates/:templateId") @RequirePermission("campaigns.manage") @HttpCode(204) async archive(@RequestCtx() ctx: Ctx, @Param("templateId") id: string) { await this.messaging.archiveTemplate(ctx, id); }
  @Post("messages") send(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.sendOne(ctx, body); }
  @Get("customers/:customerId/messages") history(@RequestCtx() ctx: Ctx, @Param("customerId") id: string) { return this.messaging.listForCustomer(ctx.organisationId, id); }
  @Get("campaigns") @RequireFeature("campaigns") campaigns(@RequestCtx() ctx: Ctx) { return this.messaging.listCampaigns(ctx.organisationId); }
  @Post("campaigns/preview") @HttpCode(200) @RequirePermission("campaigns.manage") @RequireFeature("campaigns") preview(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.previewAudience(ctx.organisationId, body); }
  @Post("campaigns") @RequirePermission("campaigns.manage") @RequireFeature("campaigns") start(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.messaging.startCampaign(ctx, body); }
}

/** Meta WhatsApp Cloud API webhook (configure the callback URL and verify token in the Meta app dashboard). */
// Not rate limited: every request is signed by Meta, and campaigns can produce bursts of status updates.
@SkipThrottle()
@Controller("webhooks/meta/whatsapp")
export class MetaWebhookController {
  constructor(private readonly messaging: MessagingService) {}

  @Get() verify(@Query("hub.mode") mode: string, @Query("hub.verify_token") token: string, @Query("hub.challenge") challenge: string) {
    const expected = process.env.META_WEBHOOK_VERIFY_TOKEN;
    const same = (x: string, y: string) => timingSafeEqual(createHmac("sha256", "verify").update(x).digest(), createHmac("sha256", "verify").update(y).digest());
    if (!expected || mode !== "subscribe" || typeof token !== "string" || !same(token, expected)) throw new ForbiddenException();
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
