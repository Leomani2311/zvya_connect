import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { subscriptionTerms } from "../core/subscription-terms.js";
import { parse } from "../core/validation.js";

const SetModule = z.object({ enabled: z.boolean() });

/**
 * An organisation's own configuration from its template: profile, modules and workflow presets.
 * Organisations created before templates have no profile: every module reads as on, and modules
 * cannot be switched (their features are managed by platform admins as before).
 */
@Injectable()
export class WorkspaceService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  async overview(ctx: Ctx) {
    const organisationId = ctx.organisationId;
    const [profile, catalogue, states, workflows, terms] = await Promise.all([
      this.db.client.organisationProfile.findUnique({
        where: { organisationId },
        select: { industryKey: true, categoryKey: true, businessSize: true, sizeOverridden: true, employeeCount: true, locationCount: true, country: true, currency: true,
          businessPhone: true, addressLine: true, city: true, region: true, postalCode: true, configuration: true, createdAt: true,
          template: { select: { key: true, name: true } }, templateVersion: { select: { version: true } } },
      }),
      this.db.client.platformModule.findMany({ orderBy: { position: "asc" }, select: { key: true, name: true, description: true, category: true, icon: true, core: true, dependencies: true, availability: true } }),
      this.db.client.organisationModule.findMany({ where: { organisationId }, select: { moduleKey: true, status: true, updatedAt: true } }),
      this.db.client.organisationWorkflow.findMany({
        where: { organisationId }, orderBy: [{ kind: "asc" }, { createdAt: "asc" }],
        select: { id: true, kind: true, presetKey: true, name: true, description: true, moduleKey: true, status: true, definition: true, approvedAt: true, automationRuleId: true },
      }),
      subscriptionTerms(organisationId),
    ]);
    const stateOf = new Map(states.map((s) => [s.moduleKey, s.status]));
    const modules = catalogue.filter((m) => m.availability !== "RETIRED" || stateOf.has(m.key)).map((m) => ({
      ...m,
      // Whether the subscription includes it (always true without a subscription: legacy rules).
      inPlan: terms.state === "none" || terms.modules.has(m.key),
      // Without a template every module that exists is on (feature switches still apply).
      status: profile ? (m.core ? "ENABLED" : stateOf.get(m.key) ?? "DISABLED") : (m.availability === "AVAILABLE" ? "ENABLED" : "DISABLED"),
    }));
    const logo = await this.db.client.organisationLogo.findUnique({ where: { organisationId }, select: { version: true } });
    return { templated: Boolean(profile), profile, modules, workflows, features: ctx.features ?? null, logoVersion: logo?.version ?? null };
  }

  /** Switches a module on or off, checking dependencies both ways. Modules not built yet can only be requested. */
  async setModule(ctx: Ctx, moduleKey: string, input: unknown) {
    const { enabled } = parse(SetModule, input);
    const organisationId = ctx.organisationId;
    const profile = await this.db.client.organisationProfile.findUnique({ where: { organisationId }, select: { id: true } });
    if (!profile) throw new ConflictException("This organisation was set up before business templates: its features are managed by Zyva Connect support.");
    const catalogue = await this.db.client.platformModule.findMany({ select: { key: true, name: true, core: true, dependencies: true, availability: true } });
    const module = catalogue.find((m) => m.key === moduleKey);
    if (!module || module.availability === "RETIRED") throw new NotFoundException("Unknown module");
    if (module.core && !enabled) throw new BadRequestException(`${module.name} is part of every workspace and cannot be switched off`);
    const name = (key: string) => catalogue.find((m) => m.key === key)?.name ?? key;

    return this.db.client.$transaction(async (tx) => {
      const rows = await tx.organisationModule.findMany({ where: { organisationId }, select: { moduleKey: true, status: true } });
      const on = new Set([...catalogue.filter((m) => m.core).map((m) => m.key), ...rows.filter((r) => r.status === "ENABLED").map((r) => r.moduleKey)]);
      let status: "ENABLED" | "DISABLED" | "REQUESTED";
      if (enabled) {
        // A module the subscription does not include stays off, however it is asked for.
        const terms = await subscriptionTerms(organisationId);
        if (terms.state !== "none" && !terms.modules.has(moduleKey)) {
          throw new HttpException({ code: "MODULE_NOT_IN_PLAN", message: terms.state === "lapsed"
            ? `${module.name} is not available: your subscription has ended. Renew it to switch ${module.name} on.`
            : `${module.name} is not in your plan. Ask Zyva support to add it.` }, HttpStatus.PAYMENT_REQUIRED);
        }
        const missing = module.dependencies.filter((d) => !on.has(d));
        if (missing.length) throw new BadRequestException({ code: "MODULE_DEPENDENCY", message: `Switch on ${missing.map(name).join(" and ")} first: ${module.name} needs ${missing.length > 1 ? "them" : "it"}` });
        status = module.availability === "AVAILABLE" ? "ENABLED" : "REQUESTED";
      } else {
        const dependants = catalogue.filter((m) => on.has(m.key) && m.key !== moduleKey && m.dependencies.includes(moduleKey));
        if (dependants.length) throw new BadRequestException({ code: "MODULE_DEPENDENCY", message: `Switch off ${dependants.map((m) => m.name).join(" and ")} first: ${dependants.length > 1 ? "they need" : "it needs"} ${module.name}` });
        status = "DISABLED";
      }
      const before = rows.find((r) => r.moduleKey === moduleKey)?.status ?? "DISABLED";
      const row = await tx.organisationModule.upsert({
        where: { organisationId_moduleKey: { organisationId, moduleKey } },
        create: { organisationId, moduleKey, status, changedById: ctx.userId },
        update: { status, changedById: ctx.userId },
        select: { moduleKey: true, status: true, updatedAt: true },
      });
      if (before !== status) await this.audit.record(ctx, { action: `module.${status.toLowerCase()}`, objectType: "OrganisationModule", objectId: null, metadata: { module: moduleKey, from: before, to: status } }, tx);
      return row;
    });
  }

  /** Approves a workflow preset: its automation rule starts running. AI agents cannot be approved until they exist. */
  async approveWorkflow(ctx: Ctx, workflowId: string) {
    return this.db.client.$transaction(async (tx) => {
      const workflow = await this.workflow(tx, ctx, workflowId);
      if (workflow.kind !== "AUTOMATION" || !workflow.automationRuleId) throw new ConflictException("AI agents are not available yet. This preset is kept for when they are.");
      if (workflow.status === "ACTIVE") return workflow;
      const module = await tx.organisationModule.findUnique({ where: { organisationId_moduleKey: { organisationId: ctx.organisationId, moduleKey: workflow.moduleKey } }, select: { status: true } });
      if (module?.status !== "ENABLED") throw new ConflictException("Switch on Workflow Automation before approving workflows");
      await tx.automationRule.update({ where: { organisationId_id: { organisationId: ctx.organisationId, id: workflow.automationRuleId } }, data: { active: true } });
      const updated = await tx.organisationWorkflow.update({ where: { id: workflow.id }, data: { status: "ACTIVE", approvedById: ctx.userId, approvedAt: new Date() } });
      await this.audit.record(ctx, { action: "workflow.approved", objectType: "OrganisationWorkflow", objectId: workflow.id, metadata: { preset: workflow.presetKey, automationRuleId: workflow.automationRuleId } }, tx);
      return updated;
    });
  }

  /** Dismisses a preset: its automation rule stays switched off (and can still be edited under Automation). */
  async dismissWorkflow(ctx: Ctx, workflowId: string) {
    return this.db.client.$transaction(async (tx) => {
      const workflow = await this.workflow(tx, ctx, workflowId);
      if (workflow.automationRuleId) await tx.automationRule.update({ where: { organisationId_id: { organisationId: ctx.organisationId, id: workflow.automationRuleId } }, data: { active: false } });
      const updated = await tx.organisationWorkflow.update({ where: { id: workflow.id }, data: { status: "DISMISSED" } });
      await this.audit.record(ctx, { action: "workflow.dismissed", objectType: "OrganisationWorkflow", objectId: workflow.id, metadata: { preset: workflow.presetKey } }, tx);
      return updated;
    });
  }

  private async workflow(tx: Pick<DatabaseService["client"], "organisationWorkflow">, ctx: Ctx, workflowId: string) {
    if (!z.uuid().safeParse(workflowId).success) throw new NotFoundException();
    const workflow = await tx.organisationWorkflow.findFirst({ where: { id: workflowId, organisationId: ctx.organisationId } });
    if (!workflow) throw new NotFoundException();
    return workflow;
  }
}
