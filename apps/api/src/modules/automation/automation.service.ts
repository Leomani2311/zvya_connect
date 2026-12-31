import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import type { AutomationTrigger, Prisma } from "@zyva/database";
import { AuditService, changedFields } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { ScheduleService } from "../core/schedule.service.js";
import { featuresFor } from "../core/features.js";
import type { Ctx } from "../core/request-context.js";
import { parse } from "../core/validation.js";

const Priority = z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]);
const Conditions = z.object({
  sources: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  pipelineId: z.uuid().optional(),
  toStageId: z.uuid().optional(),
  priorities: z.array(Priority).max(4).optional(),
}).strict();
const Action = z.discriminatedUnion("type", [
  // Rotates through fixed people (userIds) or a team category's active members; onShiftOnly skips
  // people whose shifts do not cover the current time (people without shifts always count).
  z.object({ type: z.literal("ASSIGN_ROUND_ROBIN"), userIds: z.array(z.uuid()).max(50).default([]), teamCategoryId: z.uuid().optional(), onShiftOnly: z.boolean().default(false), onlyIfUnassigned: z.boolean().default(true) }),
  z.object({ type: z.literal("SET_TEAM_CATEGORY"), teamCategoryId: z.uuid() }),
  z.object({ type: z.literal("CREATE_TASK"), title: z.string().trim().min(1).max(160), dueInHours: z.number().min(0).max(24 * 60), assignTo: z.union([z.literal("LEAD_OWNER"), z.uuid()]).default("LEAD_OWNER") }),
  z.object({ type: z.literal("SET_PRIORITY"), priority: Priority }),
]);
const RuleInput = z.object({
  name: z.string().trim().min(1).max(120),
  trigger: z.enum(["LEAD_CREATED", "LEAD_STAGE_CHANGED"]),
  conditions: Conditions.default({}),
  actions: z.array(Action).min(1).max(10),
  active: z.boolean().default(true),
});
type Conditions = z.infer<typeof Conditions>;
type Action = z.infer<typeof Action>;

/** The lead fields automation rules can read and change. */
export type AutomationLead = { id: string; customerId: string; branchId: string | null; source: string; priority: string; assignedUserId: string | null; teamCategoryId: string | null; stageId: string; pipelineId: string };

@Injectable()
export class AutomationService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly schedule: ScheduleService) {}

  // ---------- Rule management ----------

  list(organisationId: string) {
    return this.db.client.automationRule.findMany({ where: { organisationId }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] });
  }

  async create(ctx: Ctx, input: unknown) {
    const data = parse(RuleInput, input);
    await this.validateReferences(ctx.organisationId, data.conditions, data.actions);
    const position = await this.db.client.automationRule.count({ where: { organisationId: ctx.organisationId } });
    const rule = await this.db.client.automationRule.create({ data: { organisationId: ctx.organisationId, ...data, position, conditions: data.conditions as Prisma.InputJsonValue, actions: data.actions as Prisma.InputJsonValue } });
    await this.audit.record(ctx, { action: "automation.created", objectType: "AutomationRule", objectId: rule.id, metadata: { trigger: data.trigger, actions: data.actions.map((a) => a.type) } });
    return rule;
  }

  async update(ctx: Ctx, id: string, input: unknown) {
    const data = parse(RuleInput.partial(), input);
    const rule = await this.db.client.automationRule.findFirst({ where: { organisationId: ctx.organisationId, id } });
    if (!rule) throw new NotFoundException();
    await this.validateReferences(ctx.organisationId, data.conditions ?? {}, data.actions ?? []);
    const updated = await this.db.client.automationRule.update({ where: { id }, data: {
      ...data, ...(data.conditions ? { conditions: data.conditions as Prisma.InputJsonValue } : {}), ...(data.actions ? { actions: data.actions as Prisma.InputJsonValue, rrCursor: 0 } : {}),
    } });
    await this.audit.record(ctx, { action: "automation.updated", objectType: "AutomationRule", objectId: id, metadata: { fields: changedFields(data) } });
    return updated;
  }

  async remove(ctx: Ctx, id: string) {
    const result = await this.db.client.automationRule.deleteMany({ where: { organisationId: ctx.organisationId, id } });
    if (!result.count) throw new NotFoundException();
    await this.audit.record(ctx, { action: "automation.deleted", objectType: "AutomationRule", objectId: id });
  }

  private async validateReferences(organisationId: string, conditions: Conditions, actions: Action[]) {
    const userIds = new Set<string>();
    const categoryIds = new Set<string>();
    for (const a of actions) {
      if (a.type === "ASSIGN_ROUND_ROBIN") {
        if (!a.userIds.length && !a.teamCategoryId) throw new BadRequestException("Choose the people or the team to assign leads to");
        a.userIds.forEach((u) => userIds.add(u));
        if (a.teamCategoryId) categoryIds.add(a.teamCategoryId);
      }
      if (a.type === "SET_TEAM_CATEGORY") categoryIds.add(a.teamCategoryId);
      if (a.type === "CREATE_TASK" && a.assignTo !== "LEAD_OWNER") userIds.add(a.assignTo);
    }
    const [members, pipeline, stage, categories] = await Promise.all([
      userIds.size ? this.db.client.membership.count({ where: { organisationId, status: "ACTIVE", userId: { in: [...userIds] } } }) : 0,
      conditions.pipelineId ? this.db.client.pipeline.count({ where: { organisationId, id: conditions.pipelineId } }) : 1,
      conditions.toStageId ? this.db.client.leadStage.count({ where: { organisationId, id: conditions.toStageId } }) : 1,
      categoryIds.size ? this.db.client.teamCategory.count({ where: { organisationId, id: { in: [...categoryIds] } } }) : 0,
    ]);
    if (categories !== categoryIds.size) throw new BadRequestException("Team category not found");
    if (members !== userIds.size) throw new BadRequestException("Every person in a rule must be an active team member");
    if (!pipeline) throw new BadRequestException("Pipeline not found");
    if (!stage) throw new BadRequestException("Stage not found");
  }

  // ---------- Execution ----------

  /** Run active rules for a trigger against one lead, inside the caller's transaction. Returns the lead as changed. */
  async run(tx: Prisma.TransactionClient, ctx: Ctx, trigger: AutomationTrigger, lead: AutomationLead, change?: { toStageId: string }) {
    // Rules do not run while automation is switched off (platform switch, or the Workflow
    // Automation module of a templated organisation), even if they are still marked active.
    if (!(ctx.features ?? await featuresFor(ctx.organisationId)).automation) return { ...lead };
    const rules = await tx.automationRule.findMany({ where: { organisationId: ctx.organisationId, trigger, active: true }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] });
    let current = { ...lead };
    for (const rule of rules) {
      if (!this.matches(rule.conditions as Conditions, current, change)) continue;
      const done: string[] = [];
      for (const action of rule.actions as Action[]) {
        const result = await this.apply(tx, ctx, rule.id, action, current);
        current = result.lead;
        if (result.did) done.push(result.did);
      }
      await tx.automationRule.update({ where: { id: rule.id }, data: { runCount: { increment: 1 }, lastRunAt: new Date() } });
      await this.audit.record({ organisationId: ctx.organisationId, userId: null }, { action: "automation.ran", objectType: "Lead", objectId: lead.id, metadata: { ruleId: rule.id, rule: rule.name, did: done } }, tx);
    }
    return current;
  }

  private matches(c: Conditions, lead: AutomationLead, change?: { toStageId: string }) {
    if (c.sources?.length && !c.sources.includes(lead.source)) return false;
    if (c.pipelineId && c.pipelineId !== lead.pipelineId) return false;
    if (c.priorities?.length && !c.priorities.includes(lead.priority as z.infer<typeof Priority>)) return false;
    if (c.toStageId && c.toStageId !== change?.toStageId) return false;
    return true;
  }

  private async apply(tx: Prisma.TransactionClient, ctx: Ctx, ruleId: string, action: Action, lead: AutomationLead): Promise<{ lead: AutomationLead; did?: string }> {
    const { organisationId } = ctx;
    switch (action.type) {
      case "ASSIGN_ROUND_ROBIN": {
        if (action.onlyIfUnassigned && lead.assignedUserId) return { lead };
        let pool: string[];
        if (action.teamCategoryId) {
          // The team's current active members, oldest first, so the rotation order is stable.
          pool = (await tx.membership.findMany({ where: { organisationId, status: "ACTIVE", teamCategoryId: action.teamCategoryId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { userId: true } })).map((m) => m.userId);
        } else {
          // Skip people who have since left the team, keeping the rotation order.
          const active = new Set((await tx.membership.findMany({ where: { organisationId, status: "ACTIVE", userId: { in: action.userIds } }, select: { userId: true } })).map((m) => m.userId));
          pool = action.userIds.filter((u) => active.has(u));
        }
        if (!pool.length) return { lead };
        let note = "";
        if (action.onShiftOnly) {
          const status = await this.schedule.statusAt(organisationId, pool, new Date(), 1, lead.branchId);
          const onShift = pool.filter((u) => status.get(u) !== "off");
          // Nobody on shift: still assign, so the lead is not left without an owner.
          if (onShift.length) pool = onShift; else note = " (nobody on shift)";
        }
        // Atomic increment: concurrent leads each get a distinct cursor value, so turns are never shared.
        const { rrCursor } = await tx.automationRule.update({ where: { id: ruleId }, data: { rrCursor: { increment: 1 } }, select: { rrCursor: true } });
        const userId = pool[(rrCursor - 1) % pool.length]!;
        // Assigning through a team also puts the lead in that team, unless it already has one.
        const teamCategoryId = action.teamCategoryId && !lead.teamCategoryId ? action.teamCategoryId : lead.teamCategoryId;
        await tx.lead.update({ where: { id: lead.id }, data: { assignedUserId: userId, teamCategoryId } });
        await tx.leadEvent.create({ data: { organisationId, leadId: lead.id, eventType: "ASSIGNED", fromValue: lead.assignedUserId, toValue: userId, note: `Assigned by automation${note}` } });
        return { lead: { ...lead, assignedUserId: userId, teamCategoryId }, did: `assigned:${userId}${note}` };
      }
      case "SET_TEAM_CATEGORY": {
        if (lead.teamCategoryId === action.teamCategoryId) return { lead };
        // The category may have been deleted since the rule was saved.
        if (!await tx.teamCategory.findFirst({ where: { organisationId, id: action.teamCategoryId }, select: { id: true } })) return { lead };
        await tx.lead.update({ where: { id: lead.id }, data: { teamCategoryId: action.teamCategoryId } });
        return { lead: { ...lead, teamCategoryId: action.teamCategoryId }, did: `team:${action.teamCategoryId}` };
      }
      case "SET_PRIORITY":
        if (lead.priority === action.priority) return { lead };
        await tx.lead.update({ where: { id: lead.id }, data: { priority: action.priority } });
        return { lead: { ...lead, priority: action.priority }, did: `priority:${action.priority}` };
      case "CREATE_TASK": {
        const assignee = action.assignTo === "LEAD_OWNER" ? lead.assignedUserId : action.assignTo;
        const task = await tx.followUpTask.create({ data: {
          organisationId, leadId: lead.id, customerId: lead.customerId, branchId: lead.branchId, assignedUserId: assignee,
          title: action.title, dueAt: new Date(Date.now() + action.dueInHours * 3600_000),
        } });
        return { lead, did: `task:${task.id}` };
      }
    }
  }
}
