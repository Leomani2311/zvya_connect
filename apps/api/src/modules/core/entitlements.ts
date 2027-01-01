import { prisma, runAsSystem } from "@zyva/database";
import { LIMIT_ENTRIES, type LimitKey } from "./entitlement-registry.js";
import { resolveFeatures, type ResolvedFeatures } from "./features.js";
import { activeOverride, limitFromPlan, type ResolvedLimit } from "./limits.js";

export type Entitlements = {
  organisationId: string;
  plan: { id: string; code: string; name: string } | null;
  features: ResolvedFeatures;
  limits: Record<LimitKey, ResolvedLimit>;
};

/**
 * Everything one organisation is entitled to, and why: each feature (resolveFeatures) and each
 * limit in the registry (limitFromPlan). The guards and limit checks use those same two rules, so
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
  const extra = (key: LimitKey) => organisation.limitOverrides.filter((o) => o.limitKey === key).reduce((sum, o) => sum + o.extra, 0);
  return {
    organisationId,
    plan: plan ? { id: plan.id, code: plan.code, name: plan.name } : null,
    features: await resolveFeatures(organisationId, organisation.featureOverrides),
    limits: Object.fromEntries((Object.keys(LIMIT_ENTRIES) as LimitKey[]).map((key) => [key, limitFromPlan(plan, key, extra(key))])) as Record<LimitKey, ResolvedLimit>,
  };
}
