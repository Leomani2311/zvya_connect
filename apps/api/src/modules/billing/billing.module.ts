import { Controller, Get, Injectable, Module, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { DatabaseService } from "../core/database.service.js";
import { entitlementsFor } from "../core/entitlements.js";
import { countCustomers, countUsers } from "../core/limits.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { readStorefront, storefrontEntries } from "../core/storefront.js";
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
        select: { status: true, source: true, interval: true, currentPeriodStart: true, currentPeriodEnd: true, trialEndsAt: true, cancelAtPeriodEnd: true, endedAt: true,
          items: { where: { removedAt: null }, orderBy: { addedAt: "asc" }, select: { kind: true, code: true, name: true, quantity: true } } },
      }),
      readStorefront(),
    ]);
    const state = entitlements!.subscription.state;
    const limit = (key: "users" | "customers", used: number) => {
      const l = entitlements!.limits[key];
      return { used, max: l.max, enforced: l.enforced };
    };
    const offer = config.enabled ? await storefrontEntries(config) : null;
    return {
      state,
      subscription,
      usage: { users: limit("users", users), customers: limit("customers", customers) },
      storefront: offer ? {
        headline: config.headline, description: config.description, termsNote: config.termsNote,
        intervals: config.intervals, annualSavingsLabel: config.annualSavingsLabel,
        checkout: config.checkout, contactEmail: config.contactEmail,
        // Checkout itself arrives with Cashfree (5e): until then nobody can pay online.
        paymentsAvailable: false,
        items: offer.entries,
      } : null,
    };
  }
}

@UseGuards(SessionGuard, TenantGuard)
@Throttle({ default: { limit: 120, ttl: 60_000 } })
@Controller("organisations/:organisationId/billing")
export class BillingController {
  constructor(private readonly billing: BillingService) {}
  @Get() @RequirePermission("billing.manage") overview(@RequestCtx() ctx: Ctx) { return this.billing.overview(ctx); }
}

@Module({ controllers: [BillingController], providers: [BillingService] })
export class BillingModule {}
