import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DEFAULT_STARTERS } from "../knowledge/knowledge.js";
import { startSignupTrial } from "../core/subscription-lifecycle.js";
import { runAsSystem, type Prisma } from "@zyva/database";
import { REGISTRATION_OPEN_KEY } from "../auth/auth.service.js";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { createOrganisationDefaults } from "../core/defaults.js";
import { parse } from "../core/validation.js";
import { checkSelection, recommend, type CatalogueModule, type Recommendation, type SizeProfile } from "./recommend.js";
import { BUSINESS_SIZES, TemplateDefinition, type BusinessSize } from "./template-definition.js";

/** The wizard's steps, in order. The session remembers the furthest one reached. */
export const ONBOARDING_STEPS = ["industry", "category", "size", "template", "modules", "automation", "details", "review"] as const;

/** How many organisations one person may own (self-service). Platform admins can create more. */
const maxOwnedOrganisations = () => Math.max(1, Number(process.env.ONBOARDING_MAX_OWNED_ORGANISATIONS ?? 10) || 10);

const Key = z.string().trim().min(1).max(60);
const Sizing = z.object({
  employeeCount: z.number().int().min(1).max(1_000_000),
  locationCount: z.number().int().min(1).max(10_000),
  sizeOverride: z.enum(BUSINESS_SIZES).nullish(),
});
const Details = z.object({
  name: z.string().trim().min(2).max(180),
  phone: z.string().trim().max(32).regex(/^[+0-9 ()-]*$/, "Use digits, spaces, +, ( ) or -").optional(),
  country: z.string().trim().regex(/^[A-Z]{2}$/, "Use a two-letter country code"),
  timezone: z.string().trim().min(1).max(64).refine((tz) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } }, "Unknown time zone"),
  addressLine: z.string().trim().max(300).optional(),
  city: z.string().trim().max(120).optional(),
  region: z.string().trim().max(120).optional(),
  postalCode: z.string().trim().max(20).optional(),
});

/** What autosave accepts: any subset of the answers, each checked as far as it goes. */
const Draft = z.object({
  industryKey: Key.optional(),
  categoryKey: Key.optional(),
  sizing: Sizing.partial().optional(),
  modules: z.array(Key).max(40).optional(),
  workflows: z.array(Key).max(40).optional(),
  aiAgents: z.array(Key).max(40).optional(),
  details: Details.partial().optional(),
}).strict();
const SaveSession = z.object({ step: z.enum(ONBOARDING_STEPS), data: Draft });

/** What creating the organisation needs. */
const Final = z.object({
  industryKey: Key,
  categoryKey: Key,
  sizing: Sizing,
  modules: z.array(Key).max(40),
  workflows: z.array(Key).max(40).default([]),
  aiAgents: z.array(Key).max(40).default([]),
  details: Details,
});
const Complete = z.object({ sessionId: z.uuid(), confirmed: z.literal(true, { message: "Confirm the summary to create the organisation" }) });
const RecommendationInput = z.object({ categoryKey: Key, sizing: Sizing });

type Db = Prisma.TransactionClient | DatabaseService["client"];

@Injectable()
export class OnboardingService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  // ---------- Catalogue ----------

  /** Industries with their categories, business sizes and modules, for the wizard. */
  async catalogue() {
    const [industries, sizes, modules, defaultTemplate] = await Promise.all([
      this.db.client.industry.findMany({
        where: { active: true }, orderBy: [{ position: "asc" }, { name: "asc" }],
        select: { key: true, name: true, description: true, icon: true, categories: {
          where: { active: true }, orderBy: [{ position: "asc" }, { name: "asc" }],
          select: { key: true, name: true, description: true, icon: true, template: { select: { key: true, name: true, active: true } } },
        } },
      }),
      this.sizeProfiles(this.db.client),
      this.catalogueModules(this.db.client),
      this.db.client.businessTemplate.findFirst({ where: { isDefault: true, active: true }, select: { key: true, name: true } }),
    ]);
    return {
      industries: industries.filter((i) => i.categories.length).map((i) => ({
        ...i,
        categories: i.categories.map(({ template, ...c }) => {
          const own = template?.active ? template : null;
          return { ...c, template: own ? { key: own.key, name: own.name, tailored: true } : defaultTemplate ? { ...defaultTemplate, tailored: false } : null };
        }),
      })),
      sizes,
      modules: modules.filter((m) => m.availability !== "RETIRED"),
      steps: ONBOARDING_STEPS,
    };
  }

  private async catalogueModules(db: Db): Promise<CatalogueModule[]> {
    return db.platformModule.findMany({
      orderBy: { position: "asc" },
      select: { key: true, name: true, description: true, category: true, icon: true, core: true, dependencies: true, availability: true },
    });
  }

  private async sizeProfiles(db: Db): Promise<SizeProfile[]> {
    const rows = await db.businessSizeProfile.findMany({ orderBy: { position: "asc" } });
    return rows.map((r) => ({ size: r.size, label: r.label, minEmployees: r.minEmployees, maxEmployees: r.maxEmployees, recommendations: (r.recommendations ?? {}) as SizeProfile["recommendations"] }));
  }

  /** The published template version for a category (its own template, else the default one). */
  private async templateForCategory(db: Db, categoryKey: string) {
    const category = await db.businessCategory.findFirst({
      where: { key: categoryKey, active: true, industry: { active: true } },
      select: { key: true, name: true, industry: { select: { key: true, name: true } }, template: { select: { id: true, active: true } } },
    });
    if (!category) throw new BadRequestException("Choose one of the listed business categories");
    const templateId = category.template?.active ? category.template.id
      : (await db.businessTemplate.findFirst({ where: { isDefault: true, active: true }, select: { id: true } }))?.id;
    const version = templateId ? await db.businessTemplateVersion.findFirst({
      where: { templateId, status: "PUBLISHED" },
      select: { id: true, version: true, definition: true, template: { select: { id: true, key: true, name: true, description: true } } },
    }) : null;
    if (!version) throw new ConflictException("No published template is available for this business category yet. Contact Zyva Connect support.");
    const definition = TemplateDefinition.safeParse(version.definition);
    if (!definition.success) throw new ConflictException("This business template is misconfigured. Contact Zyva Connect support.");
    return { category, version, definition: definition.data };
  }

  /** The recommended configuration for a category and business size. */
  async recommendation(input: unknown) {
    const data = parse(RecommendationInput, input);
    const { category, version, definition } = await this.templateForCategory(this.db.client, data.categoryKey);
    const [modules, sizes] = await Promise.all([this.catalogueModules(this.db.client), this.sizeProfiles(this.db.client)]);
    return {
      category: { key: category.key, name: category.name, industry: category.industry },
      template: { ...version.template, version: version.version },
      recommendation: recommend(definition, modules, sizes, data.sizing),
    };
  }

  // ---------- Saved progress ----------

  /** The user's onboarding in progress, if any. Row-level security limits sessions to their owner. */
  async current(userId: string) {
    const session = await this.db.client.onboardingSession.findFirst({ where: { userId, status: "IN_PROGRESS" } });
    return { session: session && { id: session.id, step: session.step, data: session.data, updatedAt: session.updatedAt } };
  }

  /** Autosave: stores the answers so far and the step reached, starting a session on first save. */
  async save(userId: string, input: unknown) {
    const { step, data } = parse(SaveSession, input);
    if (data.categoryKey && data.industryKey) {
      const category = await this.db.client.businessCategory.findFirst({ where: { key: data.categoryKey, industry: { key: data.industryKey } }, select: { id: true } });
      if (!category) throw new BadRequestException("That business category is not part of the chosen industry");
    }
    const existing = await this.db.client.onboardingSession.findFirst({ where: { userId, status: "IN_PROGRESS" }, select: { id: true } });
    const saved = existing
      ? await this.db.client.onboardingSession.update({ where: { id: existing.id }, data: { step, data } })
      : await this.db.client.onboardingSession.create({ data: { userId, step, data } }).catch(async (error: unknown) => {
          // Two tabs saving at once: the partial unique index lets only one session start.
          if ((error as { code?: string }).code !== "P2002") throw error;
          const other = await this.db.client.onboardingSession.findFirstOrThrow({ where: { userId, status: "IN_PROGRESS" }, select: { id: true } });
          return this.db.client.onboardingSession.update({ where: { id: other.id }, data: { step, data } });
        });
    return { session: { id: saved.id, step: saved.step, data: saved.data, updatedAt: saved.updatedAt } };
  }

  /** Starts over: the session in progress is kept as abandoned. */
  async discard(userId: string) {
    await this.db.client.onboardingSession.updateMany({ where: { userId, status: "IN_PROGRESS" }, data: { status: "ABANDONED" } });
  }

  // ---------- Provisioning ----------

  /**
   * Creates the organisation from the saved session, in one transaction: organisation, owner
   * membership, main branch, pipeline and sources from the template, profile with a copy of the
   * configuration, modules, role presets, workflow presets (inactive, waiting for approval) and
   * audit entries. Safe to repeat: the session is claimed inside the transaction, so a repeated
   * or concurrent request returns the organisation the first one created and never makes another.
   */
  async complete(userId: string, input: unknown) {
    const { sessionId } = parse(Complete, input);
    const session = await this.db.client.onboardingSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException("Onboarding session not found");
    if (session.status === "COMPLETED" && session.resultOrganisationId) return this.result(session.resultOrganisationId, true);
    if (session.status !== "IN_PROGRESS") throw new ConflictException("This onboarding was discarded. Start again.");
    const answers = parse(Final, session.data);

    const registration = await this.db.client.platformSetting.findUnique({ where: { key: REGISTRATION_OPEN_KEY } });
    if (registration?.value === false) throw new ForbiddenException("New organisations are closed. Contact Zyva Connect to get a workspace.");
    const owned = await this.db.client.membership.count({ where: { userId, role: "OWNER", status: "ACTIVE" } });
    if (owned >= maxOwnedOrganisations()) throw new ForbiddenException(`You already own ${owned} organisations, the most one person can create. Contact Zyva Connect for more.`);

    const { category, version, definition } = await this.templateForCategory(this.db.client, answers.categoryKey);
    if (category.industry.key !== answers.industryKey) throw new BadRequestException("That business category is not part of the chosen industry");
    const [catalogue, sizes] = await Promise.all([this.catalogueModules(this.db.client), this.sizeProfiles(this.db.client)]);
    const recommendation = recommend(definition, catalogue, sizes, answers.sizing);
    const selection = checkSelection(recommendation, answers.modules);
    if (selection.errors.length) throw new BadRequestException({ code: "MODULE_SELECTION", message: selection.errors[0], issues: selection.errors.map((message) => ({ path: ["modules"], message })) });

    const organisationId = randomUUID();
    // System context: the organisation does not exist yet, so no tenant context can cover these
    // writes; every row written belongs to the organisation created here.
    const createdId = await runAsSystem(() => this.db.client.$transaction(async (tx) => {
      // Claim the session. A concurrent request waits on this row and then finds it completed.
      const claimed = await tx.onboardingSession.updateMany({
        where: { id: session.id, userId, status: "IN_PROGRESS" },
        data: { status: "COMPLETED", completedAt: new Date(), resultOrganisationId: organisationId },
      });
      if (!claimed.count) {
        const now = await tx.onboardingSession.findUnique({ where: { id: session.id }, select: { resultOrganisationId: true } });
        if (now?.resultOrganisationId) return now.resultOrganisationId;
        throw new ConflictException("This onboarding was discarded. Start again.");
      }
      await this.provision(tx, { organisationId, userId, sessionId: session.id, answers, recommendation, selection, category, version, definition });
      return organisationId;
    }, { timeout: 30_000 }));
    return this.result(createdId, createdId !== organisationId);
  }

  private async provision(tx: Prisma.TransactionClient, p: {
    organisationId: string; userId: string; sessionId: string;
    answers: z.infer<typeof Final>; recommendation: Recommendation; selection: ReturnType<typeof checkSelection>;
    category: Awaited<ReturnType<OnboardingService["templateForCategory"]>>["category"];
    version: Awaited<ReturnType<OnboardingService["templateForCategory"]>>["version"];
    definition: TemplateDefinition;
  }) {
    const { organisationId, userId, answers, recommendation, selection, definition } = p;
    const ctx = { organisationId, userId };
    const settings = definition.settings;

    await tx.organisation.create({ data: { id: organisationId, name: answers.details.name, timezone: answers.details.timezone, industry: p.category.name } });
    await tx.membership.create({ data: { organisationId, userId, role: "OWNER", status: "ACTIVE" } });
    await tx.branch.create({ data: { organisationId, name: "Main branch", timezone: answers.details.timezone } });
    const pipeline = await createOrganisationDefaults(tx, organisationId, { stages: settings.pipelineStages, sources: settings.leadSources });
    const stages = await tx.leadStage.findMany({ where: { organisationId, pipelineId: pipeline.id }, select: { id: true, key: true } });

    const enabled = new Set(selection.enabled);
    const acceptedWorkflows = new Set(answers.workflows);
    const workflows = recommendation.workflows.filter((w) => acceptedWorkflows.has(w.key) && enabled.has(w.module));
    const acceptedAgents = new Set(answers.aiAgents);
    const agents = recommendation.aiAgents.filter((a) => acceptedAgents.has(a.key));

    await tx.organisationProfile.create({ data: {
      organisationId, templateId: p.version.template.id, templateVersionId: p.version.id,
      industryKey: p.category.industry.key, categoryKey: p.category.key,
      businessSize: recommendation.size as BusinessSize, sizeOverridden: recommendation.sizeOverridden,
      employeeCount: answers.sizing.employeeCount, locationCount: answers.sizing.locationCount,
      businessPhone: answers.details.phone || null, country: answers.details.country, currency: settings.currency,
      addressLine: answers.details.addressLine || null, city: answers.details.city || null, region: answers.details.region || null, postalCode: answers.details.postalCode || null,
      onboardingSessionId: p.sessionId,
      configuration: {
        template: { key: p.version.template.key, version: p.version.version },
        size: recommendation.size, automationLevel: recommendation.automationLevel, aiAgentCapacity: recommendation.aiAgentCapacity, dashboard: recommendation.dashboard,
        modules: { enabled: selection.enabled, requested: selection.requested, disabled: selection.disabled },
        workflows: workflows.map((w) => w.key), aiAgents: agents.map((a) => a.key),
        roles: recommendation.roles.map((r) => r.key), dashboardWidgets: recommendation.dashboardWidgets,
        integrations: recommendation.integrations, settings,
      } as unknown as Prisma.InputJsonValue,
    } });

    // The 30-day trial of the plan chosen under Plans & settings (none chosen: legacy rules, as before).
    await startSignupTrial(tx, organisationId, userId);

    await tx.organisationModule.createMany({ data: [
      ...selection.enabled.map((moduleKey) => ({ organisationId, moduleKey, status: "ENABLED" as const, changedById: userId })),
      ...selection.requested.map((moduleKey) => ({ organisationId, moduleKey, status: "REQUESTED" as const, changedById: userId })),
      ...selection.disabled.map((moduleKey) => ({ organisationId, moduleKey, status: "DISABLED" as const, changedById: userId })),
    ] });

    // Starter email templates (the business template's own, or neutral ones). WhatsApp and SMS ones
    // need the provider's approval, so the owner adds those from Messaging.
    const starters = (definition.messageTemplates.length ? definition.messageTemplates : DEFAULT_STARTERS).filter((t) => t.channel === "EMAIL");
    if (starters.length) {
      await tx.messageTemplate.createMany({ data: starters.map((t) => ({ organisationId, name: t.name, channel: t.channel, purpose: t.purpose, subject: t.subject ?? null, body: t.body, language: t.language, starterKey: t.key })), skipDuplicates: true });
    }

    if (recommendation.roles.length) {
      await tx.role.createMany({ data: recommendation.roles.map((r) => ({ organisationId, name: r.name, description: r.description, permissions: r.permissions })) });
    }

    const stageId = (key: string) => stages.find((s) => s.key === key)?.id;
    for (const [position, w] of workflows.entries()) {
      const { toStageKey, ...conditions } = w.automation.conditions;
      const rule = await tx.automationRule.create({ data: {
        organisationId, name: w.name, active: false, trigger: w.automation.trigger, position,
        conditions: { ...conditions, ...(toStageKey ? { pipelineId: pipeline.id, toStageId: stageId(toStageKey) } : {}) },
        actions: w.automation.actions,
      } });
      await tx.organisationWorkflow.create({ data: {
        organisationId, kind: "AUTOMATION", presetKey: w.key, name: w.name, description: w.description, moduleKey: w.module,
        status: "PENDING_APPROVAL", definition: w as unknown as Prisma.InputJsonValue, automationRuleId: rule.id,
      } });
    }
    for (const a of agents) {
      await tx.organisationWorkflow.create({ data: {
        organisationId, kind: "AI_AGENT", presetKey: a.key, name: a.name, description: a.description, moduleKey: "ai_agents",
        // AI agents are not built yet: the preset is kept so it can be offered when they are.
        status: a.available ? "PENDING_APPROVAL" : "UNAVAILABLE", definition: a as unknown as Prisma.InputJsonValue,
      } });
    }

    await this.audit.record(ctx, { action: "organisation.created_from_template", objectType: "Organisation", objectId: organisationId, metadata: {
      template: p.version.template.key, templateVersion: p.version.version, category: p.category.key, size: recommendation.size,
      modulesEnabled: selection.enabled, modulesRequested: selection.requested, workflows: workflows.map((w) => w.key), aiAgents: agents.map((a) => a.key), roles: recommendation.roles.map((r) => r.key),
    } }, tx);
  }

  private async result(organisationId: string, alreadyCreated: boolean) {
    // System context: the caller may not have a tenant context for the new organisation yet.
    const organisation = await runAsSystem(() => this.db.client.organisation.findUnique({ where: { id: organisationId }, select: { id: true, name: true } }));
    if (!organisation) throw new NotFoundException();
    return { organisation, alreadyCreated };
  }
}
