import type { Prisma, StageOutcome } from "@zyva/database";

export const DEFAULT_STAGES: Array<{ key: string; name: string; outcome: StageOutcome }> = [
  { key: "new_lead", name: "New Lead", outcome: "OPEN" },
  { key: "contacted", name: "Contacted", outcome: "OPEN" },
  { key: "interested", name: "Interested", outcome: "OPEN" },
  { key: "follow-up", name: "Follow-up", outcome: "OPEN" },
  { key: "converted", name: "Converted", outcome: "WON" },
  { key: "lost", name: "Lost", outcome: "LOST" },
];

export const DEFAULT_SOURCES = ["Walk-in", "Phone call", "WhatsApp", "Website", "Instagram", "Facebook", "Google Ads", "Referral", "Manual entry", "CSV import"];

/** Creates the default pipeline, its stages, and lead sources for a new organisation. */
export async function createOrganisationDefaults(tx: Prisma.TransactionClient, organisationId: string) {
  const pipeline = await tx.pipeline.create({ data: { organisationId, name: "Sales pipeline", isDefault: true } });
  await tx.leadStage.createMany({ data: DEFAULT_STAGES.map((stage, position) => ({
    organisationId, pipelineId: pipeline.id, key: stage.key, name: stage.name, position, outcome: stage.outcome, isTerminal: stage.outcome !== "OPEN",
  })) });
  await tx.leadSource.createMany({ data: DEFAULT_SOURCES.map((name, position) => ({ organisationId, name, position })) });
  return pipeline;
}
