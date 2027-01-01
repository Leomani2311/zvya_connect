import { Body, Controller, Get, Headers, HttpCode, Injectable, Module, Param, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { Throttle } from "@nestjs/throttler";
import { DatabaseService } from "../core/database.service.js";
import { entitlementsFor } from "../core/entitlements.js";
import { countCustomers, countUsers } from "../core/limits.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { cashfreeConfigured, readStorefront, storefrontEntries } from "../core/storefront.js";
import { PaymentsService, RENEW_WINDOW_DAYS, type OrderLine } from "./payments.service.js";
import { TenantGuard } from "../core/tenant.guard.js";

/**
 * Plan & billing for an organisation (billing.manage): its subscription, what it is using against
 * its limits, and the plans Zyva offers as platform admins set them up. Read-only until payments.
 */
@Injectable()
export class BillingService {
  constructor(private readonly db: DatabaseService) {}

  async overview(ctx: Ctx) {
    const organisationId = ctx.organisationId;
    const [entitlements, users, customers, subscription, { config }] = await Promise.all([
      entitlementsFor(organisationId),
      countUsers(this.db.client, organisationId),
      countCustomers(this.db.client, organisationId),
      // Row-level security: the organisation reads its own subscription and items.
      this.db.client.subscription.findFirst({
        where: { organisationId }, orderBy: [{ endedAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }],
        select: { id: true, status: true, source: true, interval: true, currentPeriodStart: true, currentPeriodEnd: true, trialEndsAt: true, cancelAtPeriodEnd: true, endedAt: true,
          items: { where: { removedAt: null }, orderBy: { addedAt: "asc" }, select: { itemId: true, kind: true, code: true, name: true, quantity: true } } },
      }),
      readStorefront(),
    ]);
    const state = entitlements!.subscription.state;
    const limit = (key: "users" | "customers", used: number) => {
      const l = entitlements!.limits[key];
      return { used, max: l.max, enforced: l.enforced };
    };
    const offer = config.enabled ? await storefrontEntries(config) : null;
    // A renewal already paid with other items: what the next period brings, and from when.
    const pending = subscription ? await this.db.client.paymentOrder.findFirst({
      where: { organisationId, subscriptionId: subscription.id, status: "PAID", NOT: { switchAt: null }, switchedAt: null },
      select: { switchAt: true, interval: true, lines: true },
    }) : null;
    const { id: _id, ...shown } = subscription ?? { id: null };
    void _id;
    return {
      state,
      subscription: subscription ? {
        ...shown,
        nextPeriod: pending ? { from: pending.switchAt, interval: pending.interval, items: (pending.lines as unknown as OrderLine[]).map((l) => ({ kind: l.kind, name: l.name, quantity: l.quantity })) } : null,
      } : null,
      usage: { users: limit("users", users), customers: limit("customers", customers) },
      storefront: offer ? {
        headline: config.headline, description: config.description, termsNote: config.termsNote,
        intervals: config.intervals, annualSavingsLabel: config.annualSavingsLabel,
        checkout: config.checkout, contactEmail: config.contactEmail,
        // Pay online: the page allows it, payments are on, and the server has keys for the mode.
        paymentsAvailable: config.checkout === "SELF_SERVE" && config.payments.enabled && cashfreeConfigured(config.payments.mode),
        paymentMode: config.payments.mode === "LIVE" ? "production" : "sandbox",
        renewWindowDays: RENEW_WINDOW_DAYS,
        items: offer.entries,
      } : null,
    };
  }
}

@UseGuards(SessionGuard, TenantGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
@Controller("organisations/:organisationId/billing")
export class BillingController {
  constructor(private readonly billing: BillingService, private readonly payments: PaymentsService) {}
  @Get() @RequirePermission("billing.manage") overview(@RequestCtx() ctx: Ctx) { return this.billing.overview(ctx); }
  @Post("quote") @HttpCode(200) @RequirePermission("billing.manage") @Throttle({ default: { limit: 60, ttl: 60_000 } }) quote(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.payments.quote(ctx, body); }
  @Post("checkout") @HttpCode(200) @RequirePermission("billing.manage") @Throttle({ default: { limit: 10, ttl: 60_000 } }) checkout(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.payments.checkout(ctx, body); }
  @Get("orders") @RequirePermission("billing.manage") orders(@RequestCtx() ctx: Ctx) { return this.payments.orders(ctx); }
  @Get("orders/:orderId") @RequirePermission("billing.manage") @Throttle({ default: { limit: 30, ttl: 60_000 } }) order(@RequestCtx() ctx: Ctx, @Param("orderId") orderId: string) { return this.payments.status(ctx, orderId); }
}

/** Cashfree's payment webhooks (public; signed with the Cashfree secret key, checked in PaymentsService). */
@Throttle({ default: { limit: 600, ttl: 60_000 } })
@Controller("webhooks/cashfree")
export class CashfreeWebhookController {
  constructor(private readonly payments: PaymentsService) {}
  @Post() @HttpCode(200) receive(@Req() req: Request & { rawBody?: Buffer }, @Headers() headers: Record<string, string | string[] | undefined>) { return this.payments.webhook(req.rawBody, headers); }
}

@Module({ controllers: [BillingController, CashfreeWebhookController], providers: [BillingService, PaymentsService] })
export class BillingModule {}
