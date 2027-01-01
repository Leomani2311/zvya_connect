// Sample catalogue entries to build and demonstrate the admin screens with, run with the API's
// environment:
//
//   pnpm catalogue:placeholders
//
// Every entry is marked as a placeholder and left as a draft: it cannot be activated (or sold)
// until someone replaces the values and clears the placeholder flag in the admin console. Prices
// and limits here are invented. Running it again adds only what is missing (matched by code).
import { hostname } from "node:os";
import { closeDatabase, Prisma, prisma, runAsSystem } from "@zyva/database";
import { contentProblems, type VersionContents } from "./modules/platform/platform-catalogue.service.js";
import { recordPlatformAudit } from "./modules/platform/platform-audit.js";

type Kind = "PLAN" | "MODULE" | "BUNDLE" | "ADDON";
type Sample = { kind: Kind; code: string; name: string; description: string; modules?: string[]; featureKeys?: string[]; limits?: Record<string, number | null>; monthly: number; annual?: number };

const rupees = (amount: number) => amount * 100;
const SAMPLES: Sample[] = [
  { kind: "PLAN", code: "starter", name: "Starter", description: "Placeholder: a small team getting organised.", modules: ["communication"], featureKeys: ["importExport", "leadCapture"],
    limits: { users: 3, customers: 1000, branches: 1, messagesPerMonth: 500, aiCreditsPerMonth: 0 }, monthly: rupees(999), annual: rupees(9990) },
  { kind: "PLAN", code: "growth", name: "Growth", description: "Placeholder: a growing business with appointments and campaigns.", modules: ["communication", "appointments", "marketing", "reports"], featureKeys: ["importExport", "leadCapture"],
    limits: { users: 10, customers: 10000, branches: 3, messagesPerMonth: 5000, aiCreditsPerMonth: 200 }, monthly: rupees(2999), annual: rupees(29990) },
  { kind: "PLAN", code: "scale", name: "Scale", description: "Placeholder: several branches, automation and integrations.", modules: ["communication", "appointments", "marketing", "reports", "workflows", "integrations"], featureKeys: ["importExport", "leadCapture"],
    limits: { users: 50, customers: 100000, branches: 10, messagesPerMonth: 25000, aiCreditsPerMonth: 1000 }, monthly: rupees(7999), annual: rupees(79990) },
  { kind: "MODULE", code: "marketing-module", name: "Marketing", description: "Placeholder: campaigns on any plan.", modules: ["marketing"], monthly: rupees(799) },
  { kind: "BUNDLE", code: "engagement-bundle", name: "Engagement bundle", description: "Placeholder: marketing and workflows together.", modules: ["marketing", "workflows"], monthly: rupees(1299) },
  { kind: "ADDON", code: "extra-5-users", name: "5 more team members", description: "Placeholder: extra seats.", limits: { users: 5 }, monthly: rupees(499) },
  { kind: "ADDON", code: "ai-credits-500", name: "500 AI credits a month", description: "Placeholder: more AI work each month.", limits: { aiCreditsPerMonth: 500 }, monthly: rupees(399) },
];

async function main() {
  const modules = await runAsSystem(() => prisma.platformModule.findMany({ select: { key: true, core: true, dependencies: true, featureKeys: true, availability: true } }));
  const core = modules.filter((m) => m.core && m.availability !== "RETIRED").map((m) => m.key);
  let added = 0;
  for (const [position, sample] of SAMPLES.entries()) {
    const exists = await runAsSystem(() => prisma.catalogueItem.findUnique({ where: { code: sample.code }, select: { id: true } }));
    if (exists) { console.log(`skip ${sample.code} (exists)`); continue; }
    const contents: VersionContents = {
      moduleKeys: sample.kind === "PLAN" ? [...core, ...(sample.modules ?? [])] : sample.modules ?? [],
      featureKeys: sample.featureKeys ?? [],
      limits: sample.limits ?? {},
    };
    const problems = contentProblems(sample.kind, contents, modules);
    if (problems.length) throw new Error(`${sample.code}: ${problems.join("; ")}`);
    await runAsSystem(() => prisma.$transaction(async (tx) => {
      const now = new Date();
      const item = await tx.catalogueItem.create({ data: {
        kind: sample.kind, code: sample.code, name: sample.name, description: sample.description, placeholder: true, position,
        versions: { create: { version: 1, status: "PUBLISHED", publishedAt: now, contents: contents as Prisma.InputJsonValue } },
        prices: { create: [
          { interval: "MONTHLY" as const, amountPaise: sample.monthly, effectiveFrom: now },
          ...(sample.annual ? [{ interval: "ANNUAL" as const, amountPaise: sample.annual, effectiveFrom: now }] : []),
        ] },
      } });
      await recordPlatformAudit({ userId: null }, { action: "platform.catalogue_placeholder_added_cli", targetType: "CatalogueItem", targetId: item.id, metadata: { code: sample.code, kind: sample.kind, host: hostname() } }, tx);
    }));
    added++;
    console.log(`added ${sample.kind.toLowerCase()} ${sample.code}`);
  }
  const discount = await runAsSystem(() => prisma.catalogueDiscount.findUnique({ where: { code: "LAUNCH20" }, select: { id: true } }));
  if (!discount) {
    await runAsSystem(() => prisma.catalogueDiscount.create({ data: { code: "LAUNCH20", name: "Launch offer (placeholder)", kind: "PERCENT", value: 2000, appliesTo: ["starter", "growth", "scale"], validFrom: new Date(), placeholder: true } }));
    added++;
    console.log("added discount LAUNCH20");
  }
  console.log(added ? `Added ${added} placeholder entries (drafts: they cannot be activated until the values are real).` : "Nothing to add.");
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }).finally(() => closeDatabase());
