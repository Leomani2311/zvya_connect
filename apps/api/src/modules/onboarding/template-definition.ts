import { z } from "zod";
import { isPermission } from "../core/permissions.js";
import { StarterTemplate } from "../knowledge/knowledge.js";

/**
 * The content of a business template version (BusinessTemplateVersion.definition). Checked when an
 * admin saves a version and again whenever one is read, so a malformed row cannot reach provisioning.
 * Module keys refer to PlatformModule; whether they exist is checked against the catalogue when a
 * version is saved (checkAgainstCatalogue).
 */

export const BUSINESS_SIZES = ["MICRO", "SMALL", "MEDIUM", "LARGE", "ENTERPRISE"] as const;
export type BusinessSize = (typeof BUSINESS_SIZES)[number];

const Key = z.string().trim().regex(/^[a-z][a-z0-9_-]{1,59}$/, "Use lowercase letters, digits, _ or -");
const ModuleKey = z.string().trim().regex(/^[a-z][a-z0-9_]{1,39}$/);
const Text = (max: number) => z.string().trim().min(1).max(max);
const Priority = z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]);

/**
 * Automation presets use the actions the automation engine runs, minus those that name people or
 * teams (an organisation being created has none yet). A stage is named by its key and resolved
 * against the organisation's new pipeline when it is provisioned.
 */
const PresetAction = z.discriminatedUnion("type", [
  z.object({ type: z.literal("CREATE_TASK"), title: Text(160), dueInHours: z.number().min(0).max(24 * 60), assignTo: z.literal("LEAD_OWNER").default("LEAD_OWNER") }),
  z.object({ type: z.literal("SET_PRIORITY"), priority: Priority }),
]);
const PresetConditions = z.object({
  sources: z.array(Text(80)).max(20).optional(),
  priorities: z.array(Priority).max(4).optional(),
  toStageKey: Key.optional(),
}).strict();

export const WorkflowPreset = z.object({
  key: Key,
  name: Text(120),
  description: Text(400),
  module: ModuleKey,
  approvalRequired: z.boolean().default(true),
  automation: z.object({
    trigger: z.enum(["LEAD_CREATED", "LEAD_STAGE_CHANGED"]),
    conditions: PresetConditions.default({}),
    actions: z.array(PresetAction).min(1).max(10),
  }),
}).refine((w) => w.automation.trigger === "LEAD_STAGE_CHANGED" || !w.automation.conditions.toStageKey, { message: "toStageKey only applies to LEAD_STAGE_CHANGED", path: ["automation", "conditions", "toStageKey"] });
export type WorkflowPreset = z.infer<typeof WorkflowPreset>;

/**
 * What an AI agent may do, and what it must never do. Agents only ever suggest: anything they
 * produce goes to a person first unless the capability is read-only (read_aggregates).
 */
export const AI_CAPABILITIES = ["draft_message", "suggest_task", "read_aggregates"] as const;
/** Always forbidden, whatever a template says (added when an agent preset is provisioned). */
export const AI_ALWAYS_FORBIDDEN = ["clinical_advice", "diagnosis", "prescribing", "send_without_approval", "delete_records", "change_consent"] as const;
export const AiAgentPreset = z.object({
  key: Key,
  name: Text(120),
  description: Text(400),
  capabilities: z.array(z.enum(AI_CAPABILITIES)).min(1),
  forbidden: z.array(Key).max(20).default([]),
  requiresApproval: z.boolean().default(true),
}).refine((a) => a.requiresApproval || a.capabilities.every((c) => c === "read_aggregates"), { message: "An agent that drafts or suggests actions must require approval", path: ["requiresApproval"] });
export type AiAgentPreset = z.infer<typeof AiAgentPreset>;

export const RolePreset = z.object({
  key: Key,
  name: Text(80),
  description: Text(240),
  permissions: z.array(z.string()).min(1).refine((p) => p.every(isPermission), { message: "Unknown workspace permission" }),
  /** Business sizes this role is suggested for; omitted: every size. */
  sizes: z.array(z.enum(BUSINESS_SIZES)).min(1).optional(),
});
export type RolePreset = z.infer<typeof RolePreset>;

const SizeRule = z.object({
  addRecommended: z.array(ModuleKey).default([]),
  removeRecommended: z.array(ModuleKey).default([]),
}).strict();

const Stage = z.object({ key: Key, name: Text(80), outcome: z.enum(["OPEN", "WON", "LOST"]) });

export const TemplateDefinition = z.object({
  modules: z.object({
    required: z.array(ModuleKey).default([]),
    recommended: z.array(ModuleKey).default([]),
    optional: z.array(ModuleKey).default([]),
  }),
  sizeRules: z.partialRecord(z.enum(BUSINESS_SIZES), SizeRule).default({}),
  workflows: z.array(WorkflowPreset).max(30).default([]),
  aiAgents: z.array(AiAgentPreset).max(20).default([]),
  roles: z.array(RolePreset).max(20).default([]),
  dashboardWidgets: z.array(Key).max(20).default([]),
  integrations: z.array(z.object({ key: Key, name: Text(120), module: ModuleKey })).max(30).default([]),
  /** Starter message templates a workspace gets (email ones at sign-up; the rest need a provider's approval first). */
  messageTemplates: z.array(StarterTemplate).max(20).default([])
    .refine((list) => new Set(list.map((t) => t.key)).size === list.length, { message: "Each starter message template needs its own key" })
    .refine((list) => new Set(list.map((t) => t.name.toLowerCase())).size === list.length, { message: "Each starter message template needs its own name" }),
  settings: z.object({
    country: z.string().regex(/^[A-Z]{2}$/).default("IN"),
    currency: z.string().regex(/^[A-Z]{3}$/).default("INR"),
    timezone: Text(64).default("Asia/Kolkata"),
    pipelineStages: z.array(Stage).min(2).max(20)
      .refine((s) => s.some((x) => x.outcome === "OPEN") && s.some((x) => x.outcome === "WON") && s.some((x) => x.outcome === "LOST"), { message: "Stages need at least one open, one won and one lost stage" })
      .refine((s) => new Set(s.map((x) => x.key)).size === s.length, { message: "Stage keys must be unique" }),
    leadSources: z.array(Text(80)).min(1).max(40),
    recordNotice: Text(300).optional(),
  }),
}).superRefine((d, ctx) => {
  const lists = [...d.modules.required, ...d.modules.recommended, ...d.modules.optional];
  if (new Set(lists).size !== lists.length) ctx.addIssue({ code: "custom", message: "A module is listed more than once", path: ["modules"] });
  const keys = (items: Array<{ key: string }>, path: string) => {
    if (new Set(items.map((i) => i.key)).size !== items.length) ctx.addIssue({ code: "custom", message: "Keys must be unique", path: [path] });
  };
  keys(d.workflows, "workflows"); keys(d.aiAgents, "aiAgents"); keys(d.roles, "roles");
  const stageKeys = new Set(d.settings.pipelineStages.map((s) => s.key));
  d.workflows.forEach((w, i) => {
    const key = w.automation.conditions.toStageKey;
    if (key && !stageKeys.has(key)) ctx.addIssue({ code: "custom", message: `No pipeline stage "${key}" in settings.pipelineStages`, path: ["workflows", i, "automation", "conditions", "toStageKey"] });
  });
});
export type TemplateDefinition = z.infer<typeof TemplateDefinition>;

/** Problems with a definition's references to the module catalogue (unknown modules, missing dependencies). */
export function checkAgainstCatalogue(d: TemplateDefinition, catalogue: ReadonlyArray<{ key: string; core: boolean; dependencies: string[] }>): string[] {
  const byKey = new Map(catalogue.map((m) => [m.key, m]));
  const problems: string[] = [];
  const listed = [...d.modules.required, ...d.modules.recommended, ...d.modules.optional];
  for (const key of listed) if (!byKey.has(key)) problems.push(`Unknown module "${key}"`);
  for (const m of catalogue) if (m.core && !d.modules.required.includes(m.key)) problems.push(`Core module "${m.key}" must be required`);
  for (const key of d.modules.required) {
    for (const dep of byKey.get(key)?.dependencies ?? []) if (!d.modules.required.includes(dep)) problems.push(`Required module "${key}" needs "${dep}", which is not required`);
  }
  for (const rule of Object.values(d.sizeRules)) for (const key of [...(rule?.addRecommended ?? []), ...(rule?.removeRecommended ?? [])]) {
    if (!listed.includes(key)) problems.push(`Size rule names "${key}", which the template does not list`);
  }
  for (const w of d.workflows) if (!listed.includes(w.module)) problems.push(`Workflow "${w.key}" belongs to "${w.module}", which the template does not list`);
  for (const i of d.integrations) if (!listed.includes(i.module)) problems.push(`Integration "${i.key}" belongs to "${i.module}", which the template does not list`);
  return [...new Set(problems)];
}
