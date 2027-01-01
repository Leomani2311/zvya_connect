import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { prisma, runAsSystem } from "@zyva/database";
import { featuresOffByModules } from "../onboarding/recommend.js";
import { FEATURE_ENTRIES } from "./entitlement-registry.js";

/**
 * Product areas a platform admin can switch on or off, for every organisation (the default) or for
 * one organisation (Organisation.featureOverrides). Enforced by TenantGuard through @RequireFeature,
 * and by the API-key guard and the public enquiry form for their own routes.
 *
 * Organisations created from a business template also have modules (OrganisationModule): a feature
 * that a module governs (PlatformModule.featureKeys) is on only while one of its modules is enabled.
 * Organisations without a template profile are not affected by modules.
 */
/** The on/off entries of the entitlement registry (entitlement-registry.ts), which defines them. */
export const FEATURES = FEATURE_ENTRIES;

export type FeatureKey = keyof typeof FEATURES;
export const FEATURE_KEYS = Object.keys(FEATURES) as FeatureKey[];
export const isFeatureKey = (value: string): value is FeatureKey => Object.hasOwn(FEATURES, value);
export type FeatureMap = Record<FeatureKey, boolean>;

/** Every feature this route needs (class and handler decorators both apply). Enforced by TenantGuard. */
export const RequireFeature = Reflector.createDecorator<FeatureKey>();

export const FEATURE_DEFAULTS_KEY = "features.defaults";

const CACHE_MS = 15_000;
let cached: { at: number; value: Partial<FeatureMap> } | null = null;

/** Platform-wide defaults (PlatformSetting "features.defaults"); missing keys are on. Cached for 15 s per process. */
export async function featureDefaults(): Promise<FeatureMap> {
  if (!cached || Date.now() - cached.at > CACHE_MS) {
    // System context: a platform setting, read the same way whichever tenant is being served.
    const row = await runAsSystem(() => prisma.platformSetting.findUnique({ where: { key: FEATURE_DEFAULTS_KEY } }));
    cached = { at: Date.now(), value: toFeaturePartial(row?.value) };
  }
  return Object.fromEntries(FEATURE_KEYS.map((key) => [key, cached!.value[key] ?? true])) as FeatureMap;
}

/** Drops the cached defaults (after an admin changes them in this process). */
export function forgetFeatureDefaults() { cached = null; }

/** Valid feature switches from a stored JSON value, ignoring anything else. */
export function toFeaturePartial(value: unknown): Partial<FeatureMap> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([key, on]) => isFeatureKey(key) && typeof on === "boolean")) as Partial<FeatureMap>;
}

let moduleCache: { at: number; value: Array<{ key: string; featureKeys: string[] }> } | null = null;

/** Which feature switches each module governs. Cached for 15 s per process, like the defaults. */
async function moduleFeatureMap() {
  if (!moduleCache || Date.now() - moduleCache.at > CACHE_MS) {
    // System context: the module catalogue is global.
    const value = await runAsSystem(() => prisma.platformModule.findMany({ select: { key: true, featureKeys: true } }));
    moduleCache = { at: Date.now(), value };
  }
  return moduleCache.value;
}

/** Drops the cached module catalogue (after an admin changes it in this process). */
export function forgetModuleCatalogue() { moduleCache = null; }

/** Which layer decided a feature: the platform default, the organisation's own switch, or its modules. */
export type FeatureSource = "platform_default" | "organisation_override" | "module";
/** A feature's value and why. `modules`: the modules that govern it (templated organisations only). */
export type ResolvedFeature = { on: boolean; source: FeatureSource; modules?: string[] };
export type ResolvedFeatures = Record<FeatureKey, ResolvedFeature>;

/**
 * The one rule for features, in order: the platform default, then the organisation's own switch,
 * then, for organisations created from a template, its modules (a governed feature is on only while
 * one of its modules is enabled). `source` names the layer that decided the result: a module only
 * when it switched off a feature the earlier layers allowed. Pure: every caller goes through it.
 */
export function composeFeatures(
  defaults: FeatureMap,
  overrides: Partial<FeatureMap>,
  modules: { catalogue: ReadonlyArray<{ key: string; featureKeys: string[] }>; enabled: ReadonlySet<string> } | null,
): ResolvedFeatures {
  const offByModules = modules ? featuresOffByModules(modules.catalogue, modules.enabled) : new Set<string>();
  return Object.fromEntries(FEATURE_KEYS.map((key) => {
    const overridden = overrides[key] !== undefined;
    const base = overridden ? overrides[key]! : defaults[key];
    const governing = modules ? modules.catalogue.filter((m) => m.featureKeys.includes(key)).map((m) => m.key) : [];
    const resolved: ResolvedFeature = base && offByModules.has(key)
      ? { on: false, source: "module" }
      : { on: base, source: overridden ? "organisation_override" : "platform_default" };
    return [key, governing.length ? { ...resolved, modules: governing } : resolved];
  })) as ResolvedFeatures;
}

/**
 * One organisation's features with their reasons. Read in the system context by id, because the
 * guards call it before (or without) a tenant context.
 */
export async function resolveFeatures(organisationId: string, overrides: unknown): Promise<ResolvedFeatures> {
  const [defaults, organisation] = await Promise.all([
    featureDefaults(),
    runAsSystem(() => prisma.organisation.findUnique({
      where: { id: organisationId },
      select: { profile: { select: { id: true } }, modules: { where: { status: "ENABLED" }, select: { moduleKey: true } } },
    })),
  ]);
  const modules = organisation?.profile ? { catalogue: await moduleFeatureMap(), enabled: new Set(organisation.modules.map((m) => m.moduleKey)) } : null;
  return composeFeatures(defaults, toFeaturePartial(overrides), modules);
}

/** The features one organisation has (on or off). See resolveFeatures for why. */
export async function organisationFeatures(organisationId: string, overrides: unknown): Promise<FeatureMap> {
  const resolved = await resolveFeatures(organisationId, overrides);
  return Object.fromEntries(FEATURE_KEYS.map((key) => [key, resolved[key].on])) as FeatureMap;
}

/** The features of an organisation known only by id (background work, public routes). */
export async function featuresFor(organisationId: string): Promise<FeatureMap> {
  const organisation = await runAsSystem(() => prisma.organisation.findUnique({ where: { id: organisationId }, select: { featureOverrides: true } }));
  return organisationFeatures(organisationId, organisation?.featureOverrides);
}

/** For routes outside TenantGuard (public form, API keys). */
export async function assertFeature(organisationId: string, organisationOverrides: unknown, key: FeatureKey) {
  if (!(await organisationFeatures(organisationId, organisationOverrides))[key]) throw featureOff(key);
}

export const featureOff = (key: FeatureKey) => new ForbiddenException(`${FEATURES[key].label} is not available for this organisation. Contact Zyva support to turn it on.`);
