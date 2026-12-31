import { AI_ALWAYS_FORBIDDEN, type BusinessSize, type TemplateDefinition } from "./template-definition.js";

/**
 * The template engine: turns a template definition, the module catalogue and the business's size
 * into a recommendation, and checks a module selection against it. No database access, so the
 * onboarding wizard, provisioning and the admin preview all get the same answer.
 */

export type CatalogueModule = {
  key: string; name: string; description: string; category: string; icon: string | null;
  core: boolean; dependencies: string[]; availability: "AVAILABLE" | "COMING_SOON" | "RETIRED";
};
export type SizeProfile = {
  size: BusinessSize; label: string; minEmployees: number; maxEmployees: number | null;
  recommendations: { automationLevel?: string; aiAgentCapacity?: number; dashboard?: string; integrations?: string[] };
};
export type SizingInput = { employeeCount: number; locationCount: number; sizeOverride?: BusinessSize | null };

export type ModuleTier = "required" | "recommended" | "optional";
export type RecommendedModule = CatalogueModule & { tier: ModuleTier; available: boolean; selectedByDefault: boolean };

/** The size an employee count falls into; the largest band if it is above every upper bound. */
export function sizeForEmployees(employeeCount: number, profiles: readonly SizeProfile[]): BusinessSize {
  const ordered = [...profiles].sort((a, b) => a.minEmployees - b.minEmployees);
  const match = ordered.find((p) => employeeCount >= p.minEmployees && (p.maxEmployees === null || employeeCount <= p.maxEmployees));
  return (match ?? ordered.at(-1) ?? { size: "MICRO" as BusinessSize }).size;
}

export function recommend(definition: TemplateDefinition, catalogue: readonly CatalogueModule[], profiles: readonly SizeProfile[], input: SizingInput) {
  const computedSize = sizeForEmployees(input.employeeCount, profiles);
  const size = input.sizeOverride ?? computedSize;
  const profile = profiles.find((p) => p.size === size);
  const rule = definition.sizeRules[size];
  const byKey = new Map(catalogue.map((m) => [m.key, m]));

  const recommended = new Set(definition.modules.recommended);
  for (const key of rule?.addRecommended ?? []) recommended.add(key);
  for (const key of rule?.removeRecommended ?? []) recommended.delete(key);
  const required = new Set(definition.modules.required);
  // Core modules are always required, whatever an older template version says.
  for (const m of catalogue) if (m.core) required.add(m.key);

  const tierOf = (key: string): ModuleTier => required.has(key) ? "required" : recommended.has(key) ? "recommended" : "optional";
  const listed = [...new Set([...required, ...definition.modules.recommended, ...(rule?.addRecommended ?? []), ...definition.modules.optional])];
  const modules: RecommendedModule[] = listed
    .map((key) => byKey.get(key))
    .filter((m): m is CatalogueModule => Boolean(m) && m!.availability !== "RETIRED")
    .map((m) => {
      const tier = tierOf(m.key);
      return { ...m, tier, available: m.availability === "AVAILABLE", selectedByDefault: tier !== "optional" };
    })
    .sort((a, b) => ["required", "recommended", "optional"].indexOf(a.tier) - ["required", "recommended", "optional"].indexOf(b.tier));
  const moduleAvailable = (key: string) => modules.some((m) => m.key === key && m.available);

  const integrationsForSize = new Set(profile?.recommendations.integrations ?? []);
  return {
    size,
    computedSize,
    sizeOverridden: Boolean(input.sizeOverride && input.sizeOverride !== computedSize),
    sizeLabel: profile?.label ?? size,
    automationLevel: profile?.recommendations.automationLevel ?? "standard",
    aiAgentCapacity: profile?.recommendations.aiAgentCapacity ?? 0,
    dashboard: profile?.recommendations.dashboard ?? "essentials",
    modules,
    workflows: definition.workflows.filter((w) => listed.includes(w.module)).map((w) => ({ ...w, available: moduleAvailable(w.module) })),
    aiAgents: definition.aiAgents.slice(0, Math.max(0, profile?.recommendations.aiAgentCapacity ?? definition.aiAgents.length)).map((a) => ({
      ...a,
      forbidden: [...new Set([...a.forbidden, ...AI_ALWAYS_FORBIDDEN])],
      available: moduleAvailable("ai_agents"),
    })),
    roles: definition.roles.filter((r) => !r.sizes || r.sizes.includes(size)),
    dashboardWidgets: definition.dashboardWidgets,
    integrations: definition.integrations.filter((i) => listed.includes(i.module)).map((i) => ({ ...i, recommended: integrationsForSize.has(i.key) })),
    settings: definition.settings,
  };
}
export type Recommendation = ReturnType<typeof recommend>;

/**
 * Checks the modules a user picked. Required modules must be included; every picked module's
 * dependencies must be picked too. Available modules are switched on; picked modules that are not
 * available yet are recorded as requested.
 */
export function checkSelection(recommendation: Recommendation, selected: readonly string[]) {
  const byKey = new Map(recommendation.modules.map((m) => [m.key, m]));
  const chosen = new Set(selected);
  for (const m of recommendation.modules) if (m.tier === "required") chosen.add(m.key);
  const errors: string[] = [];
  for (const key of chosen) {
    const m = byKey.get(key);
    if (!m) { errors.push(`"${key}" is not offered by this template`); continue; }
    for (const dep of m.dependencies) {
      if (!chosen.has(dep)) errors.push(`${m.name} needs ${byKey.get(dep)?.name ?? dep}`);
      else if (m.available && !byKey.get(dep)?.available) errors.push(`${m.name} needs ${byKey.get(dep)?.name ?? dep}, which is not available yet`);
    }
  }
  const picked = recommendation.modules.filter((m) => chosen.has(m.key));
  return {
    errors,
    enabled: picked.filter((m) => m.available).map((m) => m.key),
    requested: picked.filter((m) => !m.available).map((m) => m.key),
    disabled: recommendation.modules.filter((m) => !chosen.has(m.key) && m.available).map((m) => m.key),
  };
}

/**
 * Feature switches governed by modules (core/features.ts keys), given the modules an organisation
 * has switched on. A feature that no module governs is not affected.
 */
export function featuresOffByModules(catalogue: ReadonlyArray<{ key: string; featureKeys: string[] }>, enabledModules: ReadonlySet<string>): Set<string> {
  const governed = new Map<string, boolean>();
  for (const m of catalogue) for (const f of m.featureKeys) governed.set(f, (governed.get(f) ?? false) || enabledModules.has(m.key));
  return new Set([...governed].filter(([, on]) => !on).map(([f]) => f));
}
