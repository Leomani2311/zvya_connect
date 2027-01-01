import { prisma, runAsSystem } from "@zyva/database";
import { z } from "zod";
import { FEATURE_ENTRIES, LIMIT_ENTRIES, type LimitKey } from "./entitlement-registry.js";
import { accessEnds } from "./subscription-lifecycle.js";

/** Live statuses: the subscription has not ended (its period may still have run out). */
const LIVE = ["TRIALING", "ACTIVE", "PAST_DUE"] as const;
const LIMIT_KEYS = Object.keys(LIMIT_ENTRIES) as LimitKey[];

/** A catalogue version's contents, as published (validated again when read). */
const Contents = z.object({
  moduleKeys: z.array(z.string()).default([]),
  featureKeys: z.array(z.string()).default([]),
  limits: z.record(z.string(), z.number().int().min(0).nullable()).default({}),
});

/** Features a lapsed organisation keeps (the registry marks them; e.g. exporting its own data). */
export const KEPT_WHEN_LAPSED = new Set(Object.entries(FEATURE_ENTRIES).filter(([, e]) => (e as { keepWhenLapsed?: boolean }).keepWhenLapsed).map(([key]) => key));

/**
 * What an organisation's subscription entitles it to. Subscriptions are the source of features
 * and limits only for organisations that have one; the rest keep the legacy rules.
 *
 * - none: never subscribed. Legacy plan and switches, unchanged.
 * - in_force: a live subscription whose period has not run out (paid ones: plus the grace period). Modules: the plan's, its extras'
 *   and the core ones. Features no module governs: the plan's list. Limits: the plan's plus
 *   add-ons times their quantity.
 * - lapsed: the latest subscription ended, or its period ran out (before the job that expires it
 *   has run). Core modules only, the features the registry keeps, and the last plan's limits
 *   without add-ons (decided 2027-01-01: core only, data kept).
 *
 * Admin limit overrides (extra from Zyva) apply on top in every state, as before.
 */
export type SubscriptionTerms =
  | { state: "none" }
  | {
      state: "in_force" | "lapsed";
      subscription: { id: string; status: string; source: string; currentPeriodEnd: Date | null; cancelAtPeriodEnd: boolean; endedAt: Date | null };
      plan: { code: string; name: string } | null;
      modules: ReadonlySet<string>;
      featureKeys: ReadonlySet<string>;
      /** The plan's value for each limit: null is unlimited; a limit the plan does not state is 0. */
      planLimits: Record<LimitKey, number | null>;
      /** Added by add-ons (0 when lapsed). */
      addons: Record<LimitKey, number>;
    };

const NONE = { state: "none" } as const;

/**
 * Reads the terms in the system context, by id: the catalogue is platform-only, and the guards and
 * limit checks call this inside (or before) an organisation's request.
 */
export async function subscriptionTerms(organisationId: string, now = new Date()): Promise<SubscriptionTerms> {
  const [subscription, core] = await runAsSystem(() => Promise.all([
    prisma.subscription.findFirst({
      where: { organisationId },
      // The live one if there is one, else the most recently ended.
      orderBy: [{ endedAt: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }],
      include: { items: { orderBy: { addedAt: "asc" }, include: { version: { select: { contents: true } } } } },
    }),
    prisma.platformModule.findMany({ where: { core: true }, select: { key: true } }),
  ]));
  if (!subscription) return NONE;
  const live = (LIVE as readonly string[]).includes(subscription.status);
  // Paid subscriptions keep working through the grace period while payment is due.
  const until = accessEnds(subscription);
  const inForce = live && (!until || until > now);
  const current = subscription.items.filter((i) => !i.removedAt);
  const planItem = current.find((i) => i.kind === "PLAN") ?? [...subscription.items].reverse().find((i) => i.kind === "PLAN");
  const planContents = planItem ? Contents.parse(planItem.version.contents) : Contents.parse({});
  const coreKeys = core.map((m) => m.key);
  const planLimits = Object.fromEntries(LIMIT_KEYS.map((key) => [key, key in planContents.limits ? planContents.limits[key]! : 0])) as Record<LimitKey, number | null>;
  const addons = Object.fromEntries(LIMIT_KEYS.map((key) => [key, 0])) as Record<LimitKey, number>;
  const modules = new Set(coreKeys);
  let featureKeys: Set<string>;
  if (inForce) {
    for (const key of planContents.moduleKeys) modules.add(key);
    featureKeys = new Set(planContents.featureKeys);
    for (const item of current) {
      if (item.kind === "PLAN") continue;
      const contents = Contents.parse(item.version.contents);
      for (const key of contents.moduleKeys) modules.add(key);
      for (const key of LIMIT_KEYS) addons[key] += (contents.limits[key] ?? 0) * item.quantity;
    }
  } else {
    featureKeys = new Set(KEPT_WHEN_LAPSED);
  }
  return {
    state: inForce ? "in_force" : "lapsed",
    subscription: { id: subscription.id, status: subscription.status, source: subscription.source, currentPeriodEnd: subscription.currentPeriodEnd, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd, endedAt: subscription.endedAt },
    plan: planItem ? { code: planItem.code, name: planItem.name } : null,
    modules, featureKeys, planLimits, addons,
  };
}
