import { prisma, runAsSystem } from "@zyva/database";

/**
 * The one list of everything an organisation can be entitled to, with stable machine keys.
 *
 * - feature:   on or off (enforced through @RequireFeature and assertFeature, see features.ts).
 * - capacity:  how many of something an organisation may have at once (members, customers).
 * - allowance: how much it may use in a period (messages a month).
 *
 * Keys are contracts: they are stored in Organisation.featureOverrides, PlatformSetting
 * "features.defaults", PlatformModule.featureKeys and, later, plans and subscriptions. Never
 * rename or reuse one; retire it instead. Labels and descriptions may change freely.
 *
 * `enforced` says whether the server checks it today. An entry that is not enforced is listed so
 * plans can name it, but nothing is limited by it until its enforcement ships.
 *
 * No prices or plan amounts here: those belong to the commercial catalogue.
 */
/** keepWhenLapsed: stays on when a subscription has ended (only core modules remain otherwise). */
type Feature = { type: "feature"; label: string; description: string; enforced: true; keepWhenLapsed?: true };
type Capacity = { type: "capacity"; label: string; description: string; unit: string; enforced: boolean };
type Allowance = { type: "allowance"; label: string; description: string; unit: string; period: "month"; enforced: boolean };

export const FEATURE_ENTRIES = {
  appointments: { type: "feature", label: "Appointments", description: "Booking appointments against staff shifts", enforced: true },
  messaging: { type: "feature", label: "Messaging", description: "One-to-one email, SMS and WhatsApp messages, templates and channels", enforced: true },
  campaigns: { type: "feature", label: "Campaigns", description: "Bulk messages to a filtered audience", enforced: true },
  automation: { type: "feature", label: "Automation", description: "Rules that act when a lead is created or moves stage", enforced: true },
  reports: { type: "feature", label: "Insights", description: "Funnel, source, team and appointment reports", enforced: true },
  aiInsights: { type: "feature", label: "AI insights", description: "AI summaries on the Insights page", enforced: true },
  companyKnowledge: { type: "feature", label: "Company knowledge", description: "What the business tells ZyvaConnect about itself, for message placeholders and AI-drafted templates", enforced: true },
  importExport: { type: "feature", label: "Import and export", description: "CSV import and export of customers", enforced: true, keepWhenLapsed: true },
  leadCapture: { type: "feature", label: "Website enquiry form", description: "Public lead-capture form and QR code", enforced: true },
  openApi: { type: "feature", label: "Open API", description: "API keys for other systems to create and read leads", enforced: true },
  customerFeedback: { type: "feature", label: "Customer feedback", description: "Feedback emails after a close, a rating page for customers, and follow-ups for low ratings", enforced: true },
  prospecting: { type: "feature", label: "Prospecting", description: "Find businesses on Google Maps, save them to lists and turn them into leads", enforced: true },
  aiReplies: { type: "feature", label: "AI reply suggestions", description: "Suggested Inbox replies from Zyva's AI or the business's own AI provider key; staff review and send every reply", enforced: true },
} as const satisfies Record<string, Feature>;

export const LIMIT_ENTRIES = {
  users: { type: "capacity", label: "Team members", description: "Active members and pending invitations", unit: "member", enforced: true },
  customers: { type: "capacity", label: "Customers", description: "Customers not deleted or merged into another", unit: "customer", enforced: true },
  branches: { type: "capacity", label: "Branches", description: "Branches, including the main branch", unit: "branch", enforced: false },
  messagesPerMonth: { type: "allowance", label: "Messages a month", description: "Email, SMS and WhatsApp messages sent, one-to-one and campaigns", unit: "message", period: "month", enforced: false },
  aiCreditsPerMonth: { type: "allowance", label: "AI credits a month", description: "AI summaries and other AI work", unit: "credit", period: "month", enforced: false },
} as const satisfies Record<string, Capacity | Allowance>;

export const ENTITLEMENTS = { ...FEATURE_ENTRIES, ...LIMIT_ENTRIES };
export type EntitlementKey = keyof typeof ENTITLEMENTS;
export type LimitKey = keyof typeof LIMIT_ENTRIES;
export type EntitlementType = (typeof ENTITLEMENTS)[EntitlementKey]["type"];
export const ENTITLEMENT_KEYS = Object.keys(ENTITLEMENTS) as EntitlementKey[];
export const isEntitlementKey = (value: string): value is EntitlementKey => Object.hasOwn(ENTITLEMENTS, value);
export const isLimitKey = (value: string): value is LimitKey => Object.hasOwn(LIMIT_ENTRIES, value);

/** Letters and digits, starting with a lower-case letter (camelCase), at most 40 characters. */
export const ENTITLEMENT_KEY_PATTERN = /^[a-z][a-zA-Z0-9]{1,39}$/;

type CatalogueModule = { key: string; featureKeys: readonly string[]; dependencies: readonly string[] };

/**
 * What in a module catalogue disagrees with the registry: a module that governs an unknown or
 * non-feature key (that switch would silently do nothing), or depends on a module that does not
 * exist. Pure, so the catalogue file and the live database are checked the same way.
 */
export function catalogueProblems(modules: readonly CatalogueModule[]): string[] {
  const keys = new Set(modules.map((m) => m.key));
  const problems: string[] = [];
  for (const m of modules) {
    for (const f of m.featureKeys) {
      if (!Object.hasOwn(FEATURE_ENTRIES, f)) problems.push(`module ${m.key}: governs "${f}", which is not a feature in the entitlement registry`);
    }
    for (const d of m.dependencies) if (!keys.has(d)) problems.push(`module ${m.key}: depends on "${d}", which is not a module`);
  }
  return problems;
}

/** The same check on the modules in the database (run at start-up). */
export async function liveCatalogueProblems(): Promise<string[]> {
  const modules = await runAsSystem(() => prisma.platformModule.findMany({ select: { key: true, featureKeys: true, dependencies: true } }));
  return catalogueProblems(modules);
}
