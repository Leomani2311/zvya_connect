import { Body, Controller, Get, Headers, HttpCode, Injectable, Module, NotFoundException, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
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
import { BillingProfileInput, GST_STATES, gstinValid, invoiceView, readSeller } from "./invoices.js";
import { creditNoteView } from "./refunds.js";
import { parse } from "../core/validation.js";
import { prisma, runAsSystem } from "@zyva/database";
import { z } from "zod";
import { TenantGuard } from "../core/tenant.guard.js";

/**
 * Plan & billing for an organisation (billing.manage): its subscription, what it is using against
 * its limits, and the plans Zyva offers as platform admins set them up. Read-only until payments.
 */
@Injectable()
export class BillingService {
  constructor(private readonly db: DatabaseService) {}

  /** The organisation's details for its invoices (row-level security: its own only). */
  async profile(ctx: Ctx) {
    const [profile, organisation] = await Promise.all([
      this.db.client.billingProfile.findUnique({ where: { organisationId: ctx.organisationId } }),
      this.db.client.organisation.findUniqueOrThrow({ where: { id: ctx.organisationId }, select: { name: true, gstin: true } }),
    ]);
    // Until details are saved, the form starts from what the organisation already has.
    const gstin = organisation.gstin?.trim().toUpperCase() ?? "";
    const suggested = { legalName: organisation.name, gstin: gstinValid(gstin) ? gstin : null, stateCode: gstinValid(gstin) ? gstin.slice(0, 2) : null };
    return { suggested, profile: profile ? { legalName: profile.legalName, gstin: profile.gstin, addressLine1: profile.addressLine1, addressLine2: profile.addressLine2, city: profile.city, stateCode: profile.stateCode, postalCode: profile.postalCode, updatedAt: profile.updatedAt } : null, states: GST_STATES };
  }

  /** Saves them; used for invoices issued from now on (issued ones never change). */
  async saveProfile(ctx: Ctx, input: unknown) {
    const data = parse(BillingProfileInput, input);
    const values = { legalName: data.legalName, gstin: data.gstin ?? null, addressLine1: data.addressLine1, addressLine2: data.addressLine2 ?? null, city: data.city, stateCode: data.stateCode, postalCode: data.postalCode, updatedByUserId: ctx.userId };
    await this.db.client.billingProfile.upsert({ where: { organisationId: ctx.organisationId }, create: { organisationId: ctx.organisationId, ...values }, update: values });
    await runAsSystem(() => prisma.auditLog.create({ data: { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "billing.profile_updated", objectType: "BillingProfile", objectId: ctx.organisationId, metadata: { gstin: values.gstin, stateCode: values.stateCode } } }));
    return this.profile(ctx);
  }

  async invoices(ctx: Ctx) {
    const [invoices, notes] = await Promise.all([
      this.db.client.invoice.findMany({ where: { organisationId: ctx.organisationId }, orderBy: { issuedAt: "desc" }, take: 100, select: { id: true, number: true, issuedAt: true, totalPaise: true } }),
      this.db.client.creditNote.findMany({ where: { organisationId: ctx.organisationId }, orderBy: { issuedAt: "desc" }, take: 100, select: { id: true, number: true, issuedAt: true, totalPaise: true, invoice: { select: { number: true } } } }),
    ]);
    // Newest first; credit notes say which invoice they reduce.
    const data = [
      ...invoices.map((i) => ({ kind: "invoice" as const, ...i, against: null })),
      ...notes.map(({ invoice, ...n }) => ({ kind: "credit_note" as const, ...n, against: invoice.number })),
    ].sort((a, b) => b.issuedAt.getTime() - a.issuedAt.getTime()).slice(0, 100);
    return { data };
  }

  async creditNote(ctx: Ctx, id: string) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const note = await this.db.client.creditNote.findFirst({ where: { id, organisationId: ctx.organisationId }, include: { invoice: { select: { number: true, issuedAt: true } }, refund: { select: { method: true, reference: true, refundId: true, completedAt: true } } } });
    if (!note) throw new NotFoundException();
    return creditNoteView(note);
  }

  async invoice(ctx: Ctx, id: string) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const invoice = await this.db.client.invoice.findFirst({ where: { id, organisationId: ctx.organisationId }, include: { paymentOrder: { select: { orderId: true, method: true, reference: true, paidAt: true, interval: true } } } });
    if (!invoice) throw new NotFoundException();
    return invoiceView(invoice);
  }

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
        paymentsAvailable: config.checkout === "SELF_SERVE" && config.payments.enabled && cashfreeConfigured(config.payments.mode) && Boolean(await readSeller(this.db.client)),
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
  @Get("profile") @RequirePermission("billing.manage") profile(@RequestCtx() ctx: Ctx) { return this.billing.profile(ctx); }
  @Put("profile") @RequirePermission("billing.manage") @Throttle({ default: { limit: 20, ttl: 60_000 } }) saveProfile(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.billing.saveProfile(ctx, body); }
  @Get("invoices") @RequirePermission("billing.manage") invoices(@RequestCtx() ctx: Ctx) { return this.billing.invoices(ctx); }
  @Get("credit-notes/:creditNoteId") @RequirePermission("billing.manage") creditNote(@RequestCtx() ctx: Ctx, @Param("creditNoteId") id: string) { return this.billing.creditNote(ctx, id); }
  @Get("invoices/:invoiceId") @RequirePermission("billing.manage") invoice(@RequestCtx() ctx: Ctx, @Param("invoiceId") id: string) { return this.billing.invoice(ctx, id); }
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
