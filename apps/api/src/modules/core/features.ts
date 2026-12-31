import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { prisma, runAsSystem } from "@zyva/database";
import { featuresOffByModules } from "../onboarding/recommend.js";

/**
 * Product areas a platform admin can switch on or off, for every organisation (the default) or for
 * one organisation (Organisation.featureOverrides). Enforced by TenantGuard through @RequireFeature,
 * and by the API-key guard and the public enquiry form for their own routes.
 *
 * Organisations created from a business template also have modules (OrganisationModule): a feature
 * that a module governs (PlatformModule.featureKeys) is on only while one of its modules is enabled.
 * Organisations without a template profile are not affected by modules.
 */
export const FEATURES = {
  appointments: { label: "Appointments", description: "Booking appointments against staff shifts" },
  messaging: { label: "Messaging", description: "One-to-one email, SMS and WhatsApp messages, templates and channels" },
  campaigns: { label: "Campaigns", description: "Bulk messages to a filtered audience" },
  automation: { label: "Automation", description: "Rules that act when a lead is created or moves stage" },
  reports: { label: "Reports", description: "Funnel, source, team and appointment reports" },
  aiInsights: { label: "AI insights", description: "AI summaries on the Reports page" },
  importExport: { label: "Import and export", description: "CSV import and export of customers" },
  leadCapture: { label: "Website enquiry form", description: "Public lead-capture form and QR code" },
  openApi: { label: "Open API", description: "API keys for other systems to create and read leads" },
} as const;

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

/** The features an organisation has: its own switches over the platform defaults. */
export async function effectiveFeatures(overrides: unknown): Promise<FeatureMap> {
  return { ...await featureDefaults(), ...toFeaturePartial(overrides) };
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

/**
 * The features one organisation has: platform defaults, then its own switches, then its modules
 * (only for organisations created from a template). Read in the system context by id, because the
 * guards call it before (or without) a tenant context.
 */
export async function organisationFeatures(organisationId: string, overrides: unknown): Promise<FeatureMap> {
  const features = await effectiveFeatures(overrides);
  const organisation = await runAsSystem(() => prisma.organisation.findUnique({
    where: { id: organisationId },
    select: { profile: { select: { id: true } }, modules: { where: { status: "ENABLED" }, select: { moduleKey: true } } },
  }));
  if (!organisation?.profile) return features;
  for (const key of featuresOffByModules(await moduleFeatureMap(), new Set(organisation.modules.map((m) => m.moduleKey)))) {
    if (isFeatureKey(key)) features[key] = false;
  }
  return features;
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
