import { prisma, runAsSystem, type Prisma } from "@zyva/database";
import { z } from "zod";
import { Contents } from "../platform/platform-catalogue.service.js";

/**
 * The subscription page customers see (Plan & billing), as platform admins set it up: which
 * catalogue items appear and in what order, the texts, the billing options and whether online
 * payment is on. Prices are never part of it: they come from the catalogue, and totals (with GST)
 * are worked out here on the server.
 */
export const STOREFRONT_KEY = "billing.storefront";

const text = (max: number) => z.string().trim().max(max);
export const StorefrontItem = z.object({
  itemId: z.uuid(),
  /** Shown first and marked; plans only, at most one. */
  recommended: z.boolean().default(false),
  badge: text(24).default(""),
  highlights: z.array(text(120).min(1)).max(8).default([]),
}).strict();

export const Storefront = z.object({
  /** Off: customers see their subscription only, and are asked to contact Zyva to change it. */
  enabled: z.boolean().default(false),
  headline: text(120).default("Choose your plan"),
  description: text(600).default(""),
  termsNote: text(600).default(""),
  intervals: z.enum(["MONTHLY", "ANNUAL", "BOTH"]).default("BOTH"),
  annualSavingsLabel: text(40).default(""),
  /** SELF_SERVE: customers pay at checkout (when payments are on). CONTACT_SALES: they ask Zyva. */
  checkout: z.enum(["SELF_SERVE", "CONTACT_SALES"]).default("CONTACT_SALES"),
  contactEmail: z.union([z.email().max(200), z.literal("")]).default(""),
  /** GST in basis points (1800 = 18%). Applied on the server to prices that exclude it. */
  gstRateBasisPoints: z.number().int().min(0).max(5000).default(1800),
  payments: z.object({ enabled: z.boolean().default(false), mode: z.enum(["TEST", "LIVE"]).default("TEST") }).strict().default({ enabled: false, mode: "TEST" }),
  items: z.array(StorefrontItem).max(30).default([]),
}).strict();
export type StorefrontConfig = z.infer<typeof Storefront>;

/** The saved configuration, or the defaults (switched off) when none is saved or it no longer parses. */
export async function readStorefront(db: Pick<Prisma.TransactionClient, "platformSetting"> = prisma): Promise<{ config: StorefrontConfig; updatedAt: Date | null }> {
  const row = await runAsSystem(() => db.platformSetting.findUnique({ where: { key: STOREFRONT_KEY } }));
  const parsed = Storefront.safeParse(row?.value ?? {});
  return { config: parsed.success ? parsed.data : Storefront.parse({}), updatedAt: row?.updatedAt ?? null };
}

/** Whether the server holds Cashfree keys for a mode (the keys themselves never leave the server). */
export function cashfreeConfigured(mode: "TEST" | "LIVE", env: NodeJS.ProcessEnv = process.env) {
  const prefix = mode === "LIVE" ? "CASHFREE_LIVE_" : "CASHFREE_TEST_";
  return Boolean(env[`${prefix}APP_ID`] && env[`${prefix}SECRET_KEY`]);
}

export type Quote = { interval: "MONTHLY" | "ANNUAL"; priceId: string; amountPaise: number; taxInclusive: boolean; netPaise: number; gstPaise: number; totalPaise: number; gstRateBasisPoints: number };

/**
 * What a customer pays for one price, in whole paise: the catalogue amount, then GST added to a
 * price that excludes it, or taken out of one that includes it (rounded to the nearest paisa).
 */
export function quote(price: { id: string; interval: "MONTHLY" | "ANNUAL"; amountPaise: number; taxInclusive: boolean }, gstRateBasisPoints: number): Quote {
  const rate = gstRateBasisPoints;
  const base = { interval: price.interval, priceId: price.id, amountPaise: price.amountPaise, taxInclusive: price.taxInclusive, gstRateBasisPoints: rate };
  if (price.taxInclusive) {
    const net = Math.round((price.amountPaise * 10_000) / (10_000 + rate));
    return { ...base, netPaise: net, gstPaise: price.amountPaise - net, totalPaise: price.amountPaise };
  }
  const gst = Math.round((price.amountPaise * rate) / 10_000);
  return { ...base, netPaise: price.amountPaise, gstPaise: gst, totalPaise: price.amountPaise + gst };
}

export type StorefrontEntry = {
  itemId: string; versionId: string; kind: "PLAN" | "MODULE" | "BUNDLE" | "ADDON"; code: string; name: string; description: string;
  recommended: boolean; badge: string; highlights: string[];
  contents: z.infer<typeof Contents>;
  quotes: Quote[];
  /** Annual total compared with twelve monthly totals, when both exist and annual is cheaper. */
  annualSavingsPaise: number | null;
};

/**
 * The configured items customers can see, in order: still active, not placeholders, with a
 * published version and a current price for an offered interval. Anything else is left out (and
 * reported to admins as `hidden`).
 */
export async function storefrontEntries(config: StorefrontConfig, now = new Date()) {
  const ids = config.items.map((i) => i.itemId);
  const items = ids.length ? await runAsSystem(() => prisma.catalogueItem.findMany({
    where: { id: { in: ids } },
    include: {
      versions: { where: { status: "PUBLISHED" }, select: { id: true, contents: true } },
      prices: { where: { effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] } },
    },
  })) : [];
  const offered = config.intervals === "BOTH" ? ["MONTHLY", "ANNUAL"] : [config.intervals];
  const entries: StorefrontEntry[] = [];
  const hidden: Array<{ itemId: string; name: string | null; reason: string }> = [];
  for (const chosen of config.items) {
    const item = items.find((i) => i.id === chosen.itemId);
    const why = !item ? "no longer in the catalogue" : item.status !== "ACTIVE" ? `${item.status.toLowerCase()}, not active` : item.placeholder ? "a placeholder"
      : !item.versions[0] ? "no published version" : null;
    const prices = item ? item.prices.filter((p) => offered.includes(p.interval)) : [];
    if (why || !prices.length) { hidden.push({ itemId: chosen.itemId, name: item?.name ?? null, reason: why ?? "no current price for the intervals offered" }); continue; }
    const quotes = prices.map((p) => quote(p, config.gstRateBasisPoints)).sort((a, b) => a.interval.localeCompare(b.interval) * -1);
    const monthly = quotes.find((q) => q.interval === "MONTHLY");
    const annual = quotes.find((q) => q.interval === "ANNUAL");
    const savings = monthly && annual ? monthly.totalPaise * 12 - annual.totalPaise : null;
    entries.push({
      itemId: item!.id, versionId: item!.versions[0]!.id, kind: item!.kind, code: item!.code, name: item!.name, description: item!.description,
      recommended: chosen.recommended && item!.kind === "PLAN", badge: chosen.badge, highlights: chosen.highlights,
      contents: Contents.parse(item!.versions[0]!.contents), quotes, annualSavingsPaise: savings && savings > 0 ? savings : null,
    });
  }
  return { entries, hidden };
}
