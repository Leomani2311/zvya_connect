import { BadRequestException, ConflictException, Injectable } from "@nestjs/common";
import type { Prisma } from "@zyva/database";
import { z } from "zod";
import { DatabaseService } from "../core/database.service.js";
import { cashfreeConfigured, readStorefront, Storefront, STOREFRONT_KEY, storefrontEntries } from "../core/storefront.js";
import { parse } from "../core/validation.js";
import { GST_STATES, readSeller, Seller, SELLER_KEY } from "../billing/invoices.js";
import { recordPlatformAudit } from "./platform-audit.js";
import type { Admin } from "./platform.service.js";

/** Saving needs the time of the configuration it was based on, so two admins cannot overwrite each other. */
const SaveInput = z.object({ config: Storefront, basedOn: z.iso.datetime().nullable() }).strict();
const SellerInput = z.object({ seller: z.unknown(), basedOn: z.iso.datetime().nullable() }).strict();

/** The subscription page customers see, as platform admins set it up (plans.manage). */
@Injectable()
export class PlatformStorefrontService {
  constructor(private readonly db: DatabaseService) {}

  async get() {
    const { config, updatedAt } = await readStorefront(this.db.client);
    const now = new Date();
    const [preview, options] = await Promise.all([
      storefrontEntries(config, now),
      this.db.client.catalogueItem.findMany({
        where: { status: "ACTIVE", placeholder: false, versions: { some: { status: "PUBLISHED" } } },
        orderBy: [{ kind: "asc" }, { position: "asc" }, { name: "asc" }],
        select: { id: true, kind: true, code: true, name: true, prices: { where: { effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }, select: { interval: true } } },
      }),
    ]);
    return {
      config, updatedAt,
      options: options.map(({ prices, ...o }) => ({ ...o, intervals: [...new Set(prices.map((p) => p.interval))] })),
      preview: preview.entries, hidden: preview.hidden,
      cashfree: { TEST: cashfreeConfigured("TEST"), LIVE: cashfreeConfigured("LIVE") },
      invoicesReady: Boolean(await readSeller(this.db.client)),
    };
  }

  /** Zyva's details as supplier on GST invoices (settings.manage). No invoice is issued without them. */
  async seller() {
    const row = await this.db.client.platformSetting.findUnique({ where: { key: SELLER_KEY } });
    const parsed = Seller.safeParse(row?.value);
    return { seller: row?.value ?? null, complete: parsed.success, updatedAt: row?.updatedAt ?? null, states: GST_STATES };
  }

  async saveSeller(actor: Admin, input: unknown) {
    const { seller: raw, basedOn } = parse(SellerInput, input);
    const seller = parse(Seller, raw);
    await this.db.client.$transaction(async (tx) => {
      const current = await tx.platformSetting.findUnique({ where: { key: SELLER_KEY } });
      if ((current?.updatedAt.toISOString() ?? null) !== basedOn) throw new ConflictException("Someone else changed the invoice details meanwhile: reload and try again");
      const value = seller as unknown as Prisma.InputJsonValue;
      await tx.platformSetting.upsert({ where: { key: SELLER_KEY }, create: { key: SELLER_KEY, value, updatedById: actor.userId }, update: { value, updatedById: actor.userId } });
      await recordPlatformAudit(actor, { action: "platform.invoice_seller_updated", targetType: "PlatformSetting", metadata: { before: current?.value ?? null, after: value } }, tx);
    });
    return this.seller();
  }

  async save(actor: Admin, input: unknown) {
    const { config, basedOn } = parse(SaveInput, input);
    const ids = config.items.map((i) => i.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException("An item is listed twice");
    const items = ids.length ? await this.db.client.catalogueItem.findMany({ where: { id: { in: ids } }, select: { id: true, kind: true, name: true, status: true, placeholder: true } }) : [];
    for (const chosen of config.items) {
      const item = items.find((i) => i.id === chosen.itemId);
      if (!item) throw new BadRequestException("Unknown catalogue item");
      if (item.status !== "ACTIVE" || item.placeholder) throw new BadRequestException(`${item.name} can't be shown: only active items that aren't placeholders can`);
      if (chosen.recommended && item.kind !== "PLAN") throw new BadRequestException(`${item.name} is not a plan: only a plan can be recommended`);
    }
    if (config.items.filter((i) => i.recommended).length > 1) throw new BadRequestException("Recommend one plan at most");
    if (config.payments.enabled && !await readSeller(this.db.client)) {
      throw new BadRequestException("Set up Zyva's invoice details (Settings) before switching online payment on: every payment gets a GST invoice");
    }
    if (config.payments.enabled && !cashfreeConfigured(config.payments.mode)) {
      throw new BadRequestException(`Cashfree ${config.payments.mode === "LIVE" ? "live" : "test"} keys are not set up on the server, so online payment can't be switched on`);
    }
    if (config.checkout === "CONTACT_SALES" && config.enabled && !config.contactEmail) throw new BadRequestException("Give a contact email for customers who want to change plan");

    await this.db.client.$transaction(async (tx) => {
      const current = await tx.platformSetting.findUnique({ where: { key: STOREFRONT_KEY } });
      // Optimistic check: the page was based on what is saved now.
      const saved = current?.updatedAt.toISOString() ?? null;
      if (saved !== basedOn) throw new ConflictException("Someone else changed the subscription page meanwhile: reload and try again");
      const value = config as unknown as Prisma.InputJsonValue;
      await tx.platformSetting.upsert({ where: { key: STOREFRONT_KEY }, create: { key: STOREFRONT_KEY, value, updatedById: actor.userId }, update: { value, updatedById: actor.userId } });
      await recordPlatformAudit(actor, { action: "platform.storefront_updated", targetType: "PlatformSetting", metadata: {
        enabled: config.enabled, checkout: config.checkout, intervals: config.intervals, gstRateBasisPoints: config.gstRateBasisPoints,
        payments: config.payments, items: config.items.map((i) => i.itemId),
      } }, tx);
    });
    return this.get();
  }
}
