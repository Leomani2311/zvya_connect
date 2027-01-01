import { prisma, runAsSystem } from "@zyva/database";
import { LIMIT_ENTRIES, type LimitKey } from "./entitlement-registry.js";
import { resolveFeatures, type ResolvedFeatures } from "./features.js";
import { activeOverride, resolveLimit, type ResolvedLimit } from "./limits.js";
import { subscriptionTerms } from "./subscription-terms.js";

export type Entitlements = {
  organisationId: string;
  /** The legacy plan (organisations that never subscribed use its limits). */
  plan: { id: string; code: string; name: string } | null;
  /** The subscription deciding features and limits: none (legacy rules), in force, or lapsed. */
  subscription: { state: "none" } | { state: "in_force" | "lapsed"; id: string; status: string; source: string; plan: { code: string; name: string } | null; currentPeriodEnd: Date | null; cancelAtPeriodEnd: boolean; endedAt: Date | null; modules: string[] };
  features: ResolvedFeatures;
  limits: Record<LimitKey, ResolvedLimit>;
};

/**
 * Everything one organisation is entitled to, and why: its subscription terms (subscriptionTerms),
 * each feature (resolveFeatures) and each limit in the registry (resolveLimit). The guards and limit checks use those same two rules, so
 * this always agrees with what the server enforces. Organisation entitlements only: what a user
 * may do (permissions) and which records they may reach (tenant scope) are checked separately.
 * Null when the organisation does not exist.
 */
export async function entitlementsFor(organisationId: string): Promise<Entitlements | null> {
  const organisation = await runAsSystem(() => prisma.organisation.findUnique({
    where: { id: organisationId },
    select: {
      featureOverrides: true, plan: { select: { id: true, code: true, name: true, maxUsers: true, maxCustomers: true } },
      limitOverrides: { where: activeOverride(), select: { limitKey: true, extra: true } },
    },
  }));
  if (!organisation) return null;
  const { plan } = organisation;
  const terms = await subscriptionTerms(organisationId);
  const extra = (key: LimitKey) => organisation.limitOverrides.filter((o) => o.limitKey === key).reduce((sum, o) => sum + o.extra, 0);
  return {
    organisationId,
    plan: plan ? { id: plan.id, code: plan.code, name: plan.name } : null,
    subscription: terms.state === "none" ? { state: "none" } : { state: terms.state, ...terms.subscription, plan: terms.plan, modules: [...terms.modules].sort() },
    features: await resolveFeatures(organisationId, organisation.featureOverrides, terms),
    limits: Object.fromEntries((Object.keys(LIMIT_ENTRIES) as LimitKey[]).map((key) => [key, resolveLimit(terms, plan, key, extra(key))])) as Record<LimitKey, ResolvedLimit>,
  };
}
