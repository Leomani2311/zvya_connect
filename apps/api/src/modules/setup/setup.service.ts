import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import type { StageOutcome } from "@zyva/database";
import { AuditService, changedFields } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { parse } from "../core/validation.js";
import { statusForStage } from "../crm/crm.service.js";
import { INDUSTRY_LABELS, PIPELINE_TEMPLATES, templateFit } from "./pipeline-templates.js";

const Outcome = z.enum(["OPEN", "WON", "LOST"]);
const slug = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "field";
const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "P2002";

/** Lead timestamps that follow from a status (used when a stage's outcome changes). */
const statusDates = (outcome: StageOutcome, now: Date) => ({
  status: statusForStage({ outcome }),
  convertedAt: outcome === "WON" ? now : null,
  lostAt: outcome === "LOST" ? now : null,
});

@Injectable()
export class SetupService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  // ---------- Pipelines & stages ----------

  /** Pipelines with ordered stages and the number of active leads in each stage (one grouped count query). */
  async listPipelines(organisationId: string, includeArchived = false) {
    const [pipelines, counts] = await Promise.all([
      this.db.client.pipeline.findMany({
        where: { organisationId, ...(includeArchived ? {} : { archivedAt: null }) },
        include: { stages: { orderBy: { position: "asc" } } },
        orderBy: [{ isDefault: "desc" }, { position: "asc" }, { createdAt: "asc" }],
      }),
      this.db.client.lead.groupBy({ by: ["stageId"], where: { organisationId, deletedAt: null }, _count: { _all: true } }),
    ]);
    const countByStage = new Map(counts.map((c) => [c.stageId, c._count._all]));
    return pipelines.map((p) => ({ ...p, stages: p.stages.map((s) => ({ ...s, leadCount: countByStage.get(s.id) ?? 0 })) }));
  }

  /**
   * Ready-made pipelines, best fit for this workspace's business first (from its onboarding profile).
   * Read-only and global; choosing one posts its stages to createPipeline.
   */
  async pipelineTemplates(organisationId: string) {
    const profile = await this.db.client.organisationProfile.findUnique({ where: { organisationId }, select: { industryKey: true, categoryKey: true } });
    const industryKey = profile?.industryKey ?? null, categoryKey = profile?.categoryKey ?? null;
    const category = categoryKey ? await this.db.client.businessCategory.findUnique({ where: { key: categoryKey }, select: { name: true } }) : null;
    const data = PIPELINE_TEMPLATES
      .map((t, i) => ({ t, i, fit: templateFit(t, industryKey, categoryKey) }))
      .sort((a, b) => b.fit - a.fit || a.i - b.i)
      .map(({ t, fit }) => ({ key: t.key, name: t.name, description: t.description, industry: t.industry, industryName: INDUSTRY_LABELS[t.industry] ?? t.industry, suggested: fit > 0, stages: t.stages }));
    return {
      business: industryKey ? { industry: industryKey, industryName: INDUSTRY_LABELS[industryKey] ?? industryKey, category: categoryKey, categoryName: category?.name ?? null } : null,
      industries: Object.entries(INDUSTRY_LABELS).filter(([k]) => PIPELINE_TEMPLATES.some((t) => t.industry === k)).map(([key, name]) => ({ key, name })),
      data,
    };
  }

  async createPipeline(ctx: Ctx, input: unknown) {
    const data = parse(z.object({
      name: z.string().trim().min(1).max(80),
      stages: z.array(z.object({ name: z.string().trim().min(1).max(80), outcome: Outcome.default("OPEN") })).min(2).max(20).optional(),
    }), input);
    const stages = data.stages ?? [{ name: "New Lead", outcome: "OPEN" }, { name: "Contacted", outcome: "OPEN" }, { name: "Converted", outcome: "WON" }, { name: "Lost", outcome: "LOST" }];
    this.assertHasOpenStage(stages);
    try {
      return await this.db.client.$transaction(async (tx) => {
        const count = await tx.pipeline.count({ where: { organisationId: ctx.organisationId } });
        const pipeline = await tx.pipeline.create({ data: { organisationId: ctx.organisationId, name: data.name, position: count } });
        await tx.leadStage.createMany({ data: this.withUniqueKeys(stages).map((s, position) => ({
          organisationId: ctx.organisationId, pipelineId: pipeline.id, key: s.key, name: s.name, position, outcome: s.outcome as StageOutcome, isTerminal: s.outcome !== "OPEN",
        })) });
        await this.audit.record(ctx, { action: "pipeline.created", objectType: "Pipeline", objectId: pipeline.id, metadata: { stages: stages.length } }, tx);
        return tx.pipeline.findUniqueOrThrow({ where: { id: pipeline.id }, include: { stages: { orderBy: { position: "asc" } } } });
      });
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A pipeline with that name already exists"); throw e; }
  }

  async updatePipeline(ctx: Ctx, id: string, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(80).optional(), isDefault: z.literal(true).optional(), archived: z.boolean().optional() }), input);
    const pipeline = await this.getPipeline(ctx.organisationId, id);
    if (data.archived && (pipeline.isDefault || data.isDefault)) throw new BadRequestException("The default pipeline cannot be archived. Make another pipeline the default first.");
    try {
      return await this.db.client.$transaction(async (tx) => {
        if (data.isDefault) await tx.pipeline.updateMany({ where: { organisationId: ctx.organisationId, isDefault: true }, data: { isDefault: false } });
        const updated = await tx.pipeline.update({ where: { id }, data: {
          ...(data.name ? { name: data.name } : {}), ...(data.isDefault ? { isDefault: true, archivedAt: null } : {}),
          ...(data.archived !== undefined ? { archivedAt: data.archived ? new Date() : null } : {}),
        } });
        await this.audit.record(ctx, { action: "pipeline.updated", objectType: "Pipeline", objectId: id, metadata: { fields: changedFields(data) } }, tx);
        return updated;
      });
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("A pipeline with that name already exists"); throw e; }
  }

  async addStage(ctx: Ctx, pipelineId: string, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(80), outcome: Outcome.default("OPEN") }), input);
    await this.getPipeline(ctx.organisationId, pipelineId);
    return this.db.client.$transaction(async (tx) => {
      const existing = await tx.leadStage.findMany({ where: { pipelineId }, select: { key: true, position: true, outcome: true } });
      const keys = new Set(existing.map((s) => s.key));
      let key = slug(data.name); for (let n = 2; keys.has(key); n++) key = `${slug(data.name).slice(0, 36)}_${n}`;
      // New open stages go before the closing (won/lost) stages; closing stages go last.
      const firstClosing = Math.min(...existing.filter((s) => s.outcome !== "OPEN").map((s) => s.position), Number.MAX_SAFE_INTEGER);
      let position = existing.length ? Math.max(...existing.map((s) => s.position)) + 1 : 0;
      if (data.outcome === "OPEN" && firstClosing !== Number.MAX_SAFE_INTEGER) {
        position = firstClosing;
        await tx.leadStage.updateMany({ where: { pipelineId, position: { gte: firstClosing } }, data: { position: { increment: 1 } } });
      }
      const stage = await tx.leadStage.create({ data: { organisationId: ctx.organisationId, pipelineId, key, name: data.name, position, outcome: data.outcome, isTerminal: data.outcome !== "OPEN" } });
      await this.audit.record(ctx, { action: "stage.created", objectType: "LeadStage", objectId: stage.id, metadata: { pipelineId, outcome: data.outcome } }, tx);
      return stage;
    });
  }

  /** Rename a stage or change its outcome; leads already in the stage take on the new status. */
  async updateStage(ctx: Ctx, stageId: string, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(80).optional(), outcome: Outcome.optional() }), input);
    const stage = await this.getStage(ctx.organisationId, stageId);
    if (data.outcome && data.outcome !== stage.outcome && stage.outcome === "OPEN") {
      const openStages = await this.db.client.leadStage.count({ where: { pipelineId: stage.pipelineId, outcome: "OPEN" } });
      if (openStages <= 1) throw new BadRequestException("A pipeline needs at least one open stage");
    }
    return this.db.client.$transaction(async (tx) => {
      const updated = await tx.leadStage.update({ where: { id: stageId }, data: { ...(data.name ? { name: data.name } : {}), ...(data.outcome ? { outcome: data.outcome, isTerminal: data.outcome !== "OPEN" } : {}) } });
      let leadsUpdated = 0;
      if (data.outcome && data.outcome !== stage.outcome) {
        leadsUpdated = (await tx.lead.updateMany({ where: { organisationId: ctx.organisationId, stageId, deletedAt: null }, data: statusDates(data.outcome, new Date()) })).count;
      }
      await this.audit.record(ctx, { action: "stage.updated", objectType: "LeadStage", objectId: stageId, metadata: { fields: changedFields(data), leadsUpdated } }, tx);
      return updated;
    });
  }

  /** Reorder: the request must list every stage of the pipeline exactly once (checked as a set). */
  async reorderStages(ctx: Ctx, pipelineId: string, input: unknown) {
    const { stageIds } = parse(z.object({ stageIds: z.array(z.uuid()).min(1).max(50) }), input);
    await this.getPipeline(ctx.organisationId, pipelineId);
    const current = await this.db.client.leadStage.findMany({ where: { pipelineId }, select: { id: true } });
    const given = new Set(stageIds);
    if (given.size !== stageIds.length || given.size !== current.length || current.some((s) => !given.has(s.id))) {
      throw new BadRequestException("Send every stage of this pipeline exactly once");
    }
    await this.db.client.$transaction([
      ...stageIds.map((id, position) => this.db.client.leadStage.update({ where: { id }, data: { position } })),
      this.db.client.auditLog.create({ data: { organisationId: ctx.organisationId, actorUserId: ctx.userId, action: "stage.reordered", objectType: "Pipeline", objectId: pipelineId } }),
    ]);
    return this.db.client.leadStage.findMany({ where: { pipelineId }, orderBy: { position: "asc" } });
  }

  /** Delete a stage. Leads in it must be moved to another stage (moveToStageId) in the same transaction. */
  async deleteStage(ctx: Ctx, stageId: string, moveToStageId?: string) {
    const stage = await this.getStage(ctx.organisationId, stageId);
    const [leadCount, siblings] = await Promise.all([
      this.db.client.lead.count({ where: { organisationId: ctx.organisationId, stageId } }),
      this.db.client.leadStage.findMany({ where: { pipelineId: stage.pipelineId }, select: { id: true, outcome: true } }),
    ]);
    if (siblings.length <= 2) throw new BadRequestException("A pipeline needs at least two stages");
    if (stage.outcome === "OPEN" && siblings.filter((s) => s.outcome === "OPEN").length <= 1) throw new BadRequestException("A pipeline needs at least one open stage");
    let target: Awaited<ReturnType<SetupService["getStage"]>> | null = null;
    if (leadCount) {
      if (!moveToStageId) throw new BadRequestException(`${leadCount} lead${leadCount === 1 ? " is" : "s are"} in this stage. Choose a stage to move ${leadCount === 1 ? "it" : "them"} to.`);
      if (moveToStageId === stageId) throw new BadRequestException("Choose a different stage");
      target = await this.getStage(ctx.organisationId, moveToStageId);
    }
    await this.db.client.$transaction(async (tx) => {
      if (target) {
        await tx.lead.updateMany({ where: { organisationId: ctx.organisationId, stageId }, data: { stageId: target.id, ...(target.outcome !== stage.outcome ? statusDates(target.outcome, new Date()) : {}) } });
      }
      await tx.leadStage.delete({ where: { id: stageId } });
      const remaining = await tx.leadStage.findMany({ where: { pipelineId: stage.pipelineId }, orderBy: { position: "asc" }, select: { id: true } });
      for (const [position, s] of remaining.entries()) await tx.leadStage.update({ where: { id: s.id }, data: { position } });
      await this.audit.record(ctx, { action: "stage.deleted", objectType: "LeadStage", objectId: stageId, metadata: { leadsMoved: leadCount, movedTo: target?.id ?? null } }, tx);
    });
    return { deleted: true, leadsMoved: leadCount };
  }

  // ---------- Lead sources ----------

  /**
   * Lead sources. With counts, each also carries `leadCount` (leads with that source, not deleted) and
   * `recentCount` (of those, created in the last 90 days); sources are matched by name, as leads store them.
   */
  async listSources(organisationId: string, includeInactive = false, withCounts = false) {
    const sources = await this.db.client.leadSource.findMany({ where: { organisationId, ...(includeInactive ? {} : { active: true }) }, orderBy: [{ position: "asc" }, { name: "asc" }] });
    if (!withCounts) return sources;
    const since = new Date(Date.now() - 90 * 86_400_000);
    const [all, recent] = await Promise.all([
      this.db.client.lead.groupBy({ by: ["source"], where: { organisationId, deletedAt: null }, _count: { _all: true } }),
      this.db.client.lead.groupBy({ by: ["source"], where: { organisationId, deletedAt: null, createdAt: { gte: since } }, _count: { _all: true } }),
    ]);
    const total = new Map(all.map((r) => [r.source, r._count._all])), last = new Map(recent.map((r) => [r.source, r._count._all]));
    return sources.map((s) => ({ ...s, leadCount: total.get(s.name) ?? 0, recentCount: last.get(s.name) ?? 0 }));
  }

  async createSource(ctx: Ctx, input: unknown) {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(80) }), input);
    try {
      const count = await this.db.client.leadSource.count({ where: { organisationId: ctx.organisationId } });
      const source = await this.db.client.leadSource.create({ data: { organisationId: ctx.organisationId, name, position: count } });
      await this.audit.record(ctx, { action: "lead_source.created", objectType: "LeadSource", objectId: source.id });
      return source;
    } catch (e) { if (isUniqueViolation(e)) throw new ConflictException("That source already exists"); throw e; }
  }

  /**
   * Rename or switch a source. Records store the source by name, so a rename also moves, in the same
   * transaction: leads, customers, ad spend, ad-lead connections and automation rule conditions. Sent
   * campaigns and consent records are history and keep the name they had.
   */
  async updateSource(ctx: Ctx, id: string, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(80).optional(), active: z.boolean().optional() }), input);
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const o = ctx.organisationId;
    try {
      return await this.db.client.$transaction(async (tx) => {
        const current = await tx.leadSource.findFirst({ where: { id, organisationId: o } });
        if (!current) throw new NotFoundException();
        const from = current.name, to = data.name;
        const renaming = to !== undefined && to !== from;
        const source = await tx.leadSource.update({ where: { id }, data });
        if (!renaming) {
          await this.audit.record(ctx, { action: "lead_source.updated", objectType: "LeadSource", objectId: id, metadata: { fields: changedFields(data) } }, tx);
          return source;
        }
        const [leads, customers, adConnections, spendRows] = [
          (await tx.lead.updateMany({ where: { organisationId: o, source: from }, data: { source: to } })).count,
          (await tx.customer.updateMany({ where: { organisationId: o, source: from }, data: { source: to } })).count,
          (await tx.adLeadConnection.updateMany({ where: { organisationId: o, sourceName: from }, data: { sourceName: to } })).count,
          (await tx.sourceSpend.updateMany({ where: { organisationId: o, source: from }, data: { source: to } })).count,
        ];
        const rules = await tx.automationRule.findMany({ where: { organisationId: o, conditions: { path: ["sources"], array_contains: [from] } }, select: { id: true, conditions: true } });
        for (const r of rules) {
          const c = r.conditions as { sources?: string[] };
          await tx.automationRule.update({ where: { id: r.id }, data: { conditions: { ...c, sources: [...new Set((c.sources ?? []).map((x) => x === from ? to : x))] } } });
        }
        const renamed = { leads, customers, adConnections, spendRows, automationRules: rules.length };
        await this.audit.record(ctx, { action: "lead_source.renamed", objectType: "LeadSource", objectId: id, metadata: { fields: changedFields(data), ...renamed } }, tx);
        return { ...source, renamed };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new ConflictException({ code: "LEAD_SOURCE_NAME_TAKEN", message: "That source already exists, or spend is already recorded under that name for the same month" });
      throw e;
    }
  }

  // ---------- Custom fields ----------

  listFields(organisationId: string, entity?: string, includeArchived = false) {
    const parsedEntity = entity ? z.enum(["CUSTOMER", "LEAD"]).parse(entity.toUpperCase()) : undefined;
    return this.db.client.customFieldDefinition.findMany({
      where: { organisationId, ...(parsedEntity ? { entity: parsedEntity } : {}), ...(includeArchived ? {} : { archivedAt: null }) },
      orderBy: [{ entity: "asc" }, { position: "asc" }],
    });
  }

  async createField(ctx: Ctx, input: unknown) {
    const data = parse(z.object({
      entity: z.enum(["CUSTOMER", "LEAD"]), label: z.string().trim().min(1).max(80),
      type: z.enum(["TEXT", "NUMBER", "DATE", "SELECT", "BOOLEAN"]),
      options: z.array(z.string().trim().min(1).max(80)).max(50).optional(), required: z.boolean().default(false),
    }).refine((v) => v.type !== "SELECT" || (v.options?.length ?? 0) >= 2, { message: "A dropdown needs at least two options" }), input);
    const options = data.type === "SELECT" ? [...new Set(data.options)] : [];
    const existing = await this.db.client.customFieldDefinition.findMany({ where: { organisationId: ctx.organisationId, entity: data.entity }, select: { key: true } });
    const keys = new Set(existing.map((f) => f.key));
    let key = slug(data.label); for (let n = 2; keys.has(key); n++) key = `${slug(data.label).slice(0, 36)}_${n}`;
    const field = await this.db.client.customFieldDefinition.create({ data: { organisationId: ctx.organisationId, entity: data.entity, key, label: data.label, type: data.type, options, required: data.required, position: existing.length } });
    await this.audit.record(ctx, { action: "custom_field.created", objectType: "CustomFieldDefinition", objectId: field.id, metadata: { entity: data.entity, type: data.type } });
    return field;
  }

  /** Label, options, required and archive can change; the type cannot (existing values would no longer fit). */
  async updateField(ctx: Ctx, id: string, input: unknown) {
    const data = parse(z.object({
      label: z.string().trim().min(1).max(80).optional(), options: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
      required: z.boolean().optional(), archived: z.boolean().optional(),
    }), input);
    const field = await this.db.client.customFieldDefinition.findFirst({ where: { id, organisationId: ctx.organisationId } });
    if (!field) throw new NotFoundException();
    if (data.options && field.type !== "SELECT") throw new BadRequestException("Only dropdown fields have options");
    if (data.options && new Set(data.options).size < 2) throw new BadRequestException("A dropdown needs at least two options");
    const updated = await this.db.client.customFieldDefinition.update({ where: { id }, data: {
      ...(data.label ? { label: data.label } : {}), ...(data.options ? { options: [...new Set(data.options)] } : {}),
      ...(data.required !== undefined ? { required: data.required } : {}),
      ...(data.archived !== undefined ? { archivedAt: data.archived ? new Date() : null } : {}),
    } });
    await this.audit.record(ctx, { action: "custom_field.updated", objectType: "CustomFieldDefinition", objectId: id, metadata: { fields: changedFields(data) } });
    return updated;
  }

  // ---------- helpers ----------

  private assertHasOpenStage(stages: Array<{ outcome: string }>) {
    if (!stages.some((s) => s.outcome === "OPEN")) throw new BadRequestException("A pipeline needs at least one open stage");
  }
  private withUniqueKeys<T extends { name: string }>(stages: T[]) {
    const seen = new Set<string>();
    return stages.map((s) => { let key = slug(s.name); for (let n = 2; seen.has(key); n++) key = `${slug(s.name).slice(0, 36)}_${n}`; seen.add(key); return { ...s, key }; });
  }
  private async getPipeline(organisationId: string, id: string) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const pipeline = await this.db.client.pipeline.findFirst({ where: { id, organisationId } });
    if (!pipeline) throw new NotFoundException("Pipeline not found");
    return pipeline;
  }
  private async getStage(organisationId: string, id: string) {
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const stage = await this.db.client.leadStage.findFirst({ where: { id, organisationId } });
    if (!stage) throw new NotFoundException("Stage not found");
    return stage;
  }
}
