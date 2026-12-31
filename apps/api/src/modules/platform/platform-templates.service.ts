import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import type { Prisma } from "@zyva/database";
import { DatabaseService } from "../core/database.service.js";
import { forgetModuleCatalogue } from "../core/features.js";
import { parse } from "../core/validation.js";
import { recommend, type SizeProfile } from "../onboarding/recommend.js";
import { BUSINESS_SIZES, checkAgainstCatalogue, TemplateDefinition } from "../onboarding/template-definition.js";
import { recordPlatformAudit } from "./platform-audit.js";
import type { Admin } from "./platform.service.js";

/**
 * Template administration for the admin console (permission templates.manage): the industry
 * directory, business sizes, the module catalogue, and business templates with versions.
 *
 * Versions: a template has drafts, at most one published version, and retired ones. Only drafts
 * can be edited or deleted (the database trigger zyva_template_version_frozen enforces this too).
 * Publishing checks the draft, retires the version it replaces, and affects new organisations
 * only: existing organisations keep their own copy of the configuration they were created with.
 */

const Key = z.string().trim().regex(/^[a-z][a-z0-9_]{1,59}$/, "Use lowercase letters, digits and _");
const Name = z.string().trim().min(2).max(120);
const Description = z.string().trim().max(400).nullish();
const Icon = z.string().trim().regex(/^[A-Za-z0-9]{1,40}$/).nullish();

const IndustryInput = z.object({ name: Name, description: Description, icon: Icon, position: z.number().int().min(0).max(10_000).optional(), active: z.boolean().optional() }).strict();
const CategoryInput = z.object({
  industryKey: Key, name: Name, description: Description, icon: Icon,
  position: z.number().int().min(0).max(10_000).optional(), active: z.boolean().optional(),
  /** Its own template; null: the default template. */
  templateKey: Key.nullish(),
}).strict();
const SizeInput = z.object({
  label: z.string().trim().min(2).max(60).optional(),
  description: z.string().trim().max(300).nullish(),
  minEmployees: z.number().int().min(1).optional(),
  maxEmployees: z.number().int().min(1).nullish(),
  recommendations: z.object({
    automationLevel: z.enum(["basic", "standard", "advanced", "enterprise"]),
    aiAgentCapacity: z.number().int().min(0).max(100),
    dashboard: z.string().trim().min(1).max(40),
    integrations: z.array(Key).max(30),
  }).strict().optional(),
}).strict();
const ModuleInput = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  description: z.string().trim().min(2).max(400).optional(),
  availability: z.enum(["AVAILABLE", "COMING_SOON", "RETIRED"]).optional(),
  planCodes: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  position: z.number().int().min(0).max(10_000).optional(),
}).strict();
const TemplateInput = z.object({
  key: Key, name: Name, description: Description, industryKey: Key.nullish(),
  /** Start from this template's published version (else the default template's). */
  basedOn: Key.optional(),
}).strict();
const TemplateUpdate = z.object({ name: Name.optional(), description: Description, industryKey: Key.nullish(), active: z.boolean().optional(), isDefault: z.literal(true).optional() }).strict();
const NewVersion = z.object({ fromVersion: z.number().int().min(1).optional(), notes: z.string().trim().max(500).optional() }).strict();
const VersionUpdate = z.object({ definition: z.unknown(), notes: z.string().trim().max(500).nullish() }).strict();
const PreviewInput = z.object({
  employeeCount: z.number().int().min(1).max(1_000_000),
  locationCount: z.number().int().min(1).max(10_000).default(1),
  sizeOverride: z.enum(BUSINESS_SIZES).nullish(),
}).strict();

type Tx = Prisma.TransactionClient;

@Injectable()
export class PlatformTemplatesService {
  constructor(private readonly db: DatabaseService) {}

  // ---------- Read ----------

  /** Everything the template screens show, in one call. */
  async overview() {
    const db = this.db.client;
    const [industries, sizes, modules, templates, usage] = await Promise.all([
      db.industry.findMany({ orderBy: [{ position: "asc" }, { name: "asc" }], include: { categories: { orderBy: [{ position: "asc" }, { name: "asc" }], include: { template: { select: { key: true, name: true } } } } } }),
      db.businessSizeProfile.findMany({ orderBy: { position: "asc" } }),
      db.platformModule.findMany({ orderBy: { position: "asc" }, include: { _count: { select: { organisations: { where: { status: "ENABLED" } } } } } }),
      db.businessTemplate.findMany({ orderBy: [{ isDefault: "desc" }, { name: "asc" }], include: {
        industry: { select: { key: true, name: true } },
        versions: { orderBy: { version: "desc" }, select: { id: true, version: true, status: true, notes: true, publishedAt: true, createdAt: true } },
        _count: { select: { categories: true } },
      } }),
      db.organisationProfile.groupBy({ by: ["templateVersionId"], _count: { _all: true } }),
    ]);
    const used = new Map(usage.map((u) => [u.templateVersionId, u._count._all]));
    return {
      industries: industries.map(({ categories, ...i }) => ({ ...i, categories: categories.map(({ template, ...c }) => ({ ...c, template })) })),
      sizes,
      modules: modules.map(({ _count, ...m }) => ({ ...m, organisationsEnabled: _count.organisations })),
      templates: templates.map(({ versions, _count, ...t }) => ({
        ...t, categories: _count.categories,
        organisations: versions.reduce((n, v) => n + (used.get(v.id) ?? 0), 0),
        versions: versions.map((v) => ({ ...v, organisations: used.get(v.id) ?? 0 })),
      })),
    };
  }

  /** One version with its full definition and any problems found in it. */
  async version(templateKey: string, version: number) {
    const found = await this.findVersion(this.db.client, templateKey, version);
    return { ...found, problems: await this.problems(this.db.client, found.definition) };
  }

  /** What onboarding would recommend from this version for a given size (drafts included). */
  async preview(templateKey: string, version: number, input: unknown) {
    const data = parse(PreviewInput, input);
    const found = await this.findVersion(this.db.client, templateKey, version);
    const definition = TemplateDefinition.safeParse(found.definition);
    if (!definition.success) throw new BadRequestException({ message: "This version is not valid yet", issues: definition.error.issues });
    const [modules, sizes] = await Promise.all([
      this.db.client.platformModule.findMany({ orderBy: { position: "asc" }, select: { key: true, name: true, description: true, category: true, icon: true, core: true, dependencies: true, availability: true } }),
      this.db.client.businessSizeProfile.findMany({ orderBy: { position: "asc" } }),
    ]);
    const profiles: SizeProfile[] = sizes.map((s) => ({ size: s.size, label: s.label, minEmployees: s.minEmployees, maxEmployees: s.maxEmployees, recommendations: (s.recommendations ?? {}) as SizeProfile["recommendations"] }));
    return recommend(definition.data, modules, profiles, data);
  }

  // ---------- Directory ----------

  async saveIndustry(actor: Admin, key: string, input: unknown) {
    const k = parse(Key, key);
    const data = parse(IndustryInput, input);
    return this.db.client.$transaction(async (tx) => {
      const existing = await tx.industry.findUnique({ where: { key: k }, select: { id: true } });
      const industry = existing
        ? await tx.industry.update({ where: { key: k }, data })
        : await tx.industry.create({ data: { key: k, ...data, position: data.position ?? await tx.industry.count() } });
      await recordPlatformAudit(actor, { action: existing ? "platform.industry_updated" : "platform.industry_created", targetType: "Industry", targetId: industry.id, metadata: { key: k, fields: Object.keys(data) } }, tx);
      return industry;
    });
  }

  async saveCategory(actor: Admin, key: string, input: unknown) {
    const k = parse(Key, key);
    const { industryKey, templateKey, ...data } = parse(CategoryInput, input);
    return this.db.client.$transaction(async (tx) => {
      const industry = await tx.industry.findUnique({ where: { key: industryKey }, select: { id: true } });
      if (!industry) throw new BadRequestException("Unknown industry");
      let templateId: string | null | undefined = undefined;
      if (templateKey === null) templateId = null;
      else if (templateKey) templateId = (await this.usableTemplate(tx, templateKey)).id;
      const existing = await tx.businessCategory.findUnique({ where: { key: k }, select: { id: true } });
      const fields = { ...data, industryId: industry.id, ...(templateId !== undefined ? { templateId } : {}) };
      const category = existing
        ? await tx.businessCategory.update({ where: { key: k }, data: fields })
        : await tx.businessCategory.create({ data: { key: k, ...fields, position: data.position ?? await tx.businessCategory.count({ where: { industryId: industry.id } }) } });
      await recordPlatformAudit(actor, { action: existing ? "platform.category_updated" : "platform.category_created", targetType: "BusinessCategory", targetId: category.id, metadata: { key: k, industryKey, templateKey: templateKey ?? null } }, tx);
      return category;
    });
  }

  /** Changes one size; the five sizes must still cover 1 employee upwards without gaps or overlaps. */
  async updateSize(actor: Admin, size: string, input: unknown) {
    const s = parse(z.enum(BUSINESS_SIZES), size);
    const data = parse(SizeInput, input);
    return this.db.client.$transaction(async (tx) => {
      const all = await tx.businessSizeProfile.findMany({ orderBy: { position: "asc" } });
      const target = all.find((x) => x.size === s);
      if (!target) throw new NotFoundException("Unknown size");
      const after = all.map((x) => x.size === s ? { ...x, ...data, maxEmployees: data.maxEmployees === undefined ? x.maxEmployees : data.maxEmployees } : x);
      const problems: string[] = [];
      after.forEach((x, i) => {
        if (i === 0 && x.minEmployees !== 1) problems.push(`${x.label} must start at 1 employee`);
        if (x.maxEmployees !== null && x.maxEmployees < x.minEmployees) problems.push(`${x.label} ends before it starts`);
        const next = after[i + 1];
        if (next && (x.maxEmployees === null || next.minEmployees !== x.maxEmployees + 1)) problems.push(`${next.label} must start right after ${x.label} ends`);
        if (!next && x.maxEmployees !== null) problems.push(`${x.label} is the largest size and must have no upper limit`);
      });
      if (problems.length) throw new BadRequestException(problems.join(". "));
      const updated = await tx.businessSizeProfile.update({ where: { size: s }, data: { ...data, ...(data.recommendations ? { recommendations: data.recommendations } : {}) } });
      await recordPlatformAudit(actor, { action: "platform.size_updated", targetType: "BusinessSizeProfile", targetId: null, metadata: { size: s, fields: Object.keys(data) } }, tx);
      return updated;
    });
  }

  /**
   * Edits a module's name, description, availability, plans or order. Dependencies, core status and
   * the feature switches a module governs are part of the code and change with a migration.
   */
  async updateModule(actor: Admin, key: string, input: unknown) {
    const data = parse(ModuleInput, input);
    const result = await this.db.client.$transaction(async (tx) => {
      const module = await tx.platformModule.findUnique({ where: { key } });
      if (!module) throw new NotFoundException("Unknown module");
      if (module.core && data.availability && data.availability !== "AVAILABLE") throw new BadRequestException(`${module.name} is part of every workspace and must stay available`);
      if (data.availability === "RETIRED") {
        const dependants = await tx.platformModule.findMany({ where: { dependencies: { has: key }, availability: { not: "RETIRED" } }, select: { name: true } });
        if (dependants.length) throw new BadRequestException(`Retire ${dependants.map((d) => d.name).join(", ")} first: they need ${module.name}`);
      }
      const updated = await tx.platformModule.update({ where: { key }, data });
      await recordPlatformAudit(actor, { action: "platform.module_updated", targetType: "PlatformModule", targetId: null, metadata: { key, ...data } }, tx);
      return updated;
    });
    forgetModuleCatalogue();
    return result;
  }

  // ---------- Templates ----------

  /** A new template with a first draft, copied from an existing template's published version. */
  async createTemplate(actor: Admin, input: unknown) {
    const data = parse(TemplateInput, input);
    return this.db.client.$transaction(async (tx) => {
      if (await tx.businessTemplate.findUnique({ where: { key: data.key }, select: { id: true } })) throw new ConflictException("A template with this key exists");
      const source = await tx.businessTemplateVersion.findFirst({
        where: { status: "PUBLISHED", template: data.basedOn ? { key: data.basedOn } : { isDefault: true } },
        select: { definition: true, version: true, template: { select: { key: true } } },
      });
      if (!source) throw new BadRequestException("There is no published template to start from");
      const industryId = data.industryKey ? (await this.industry(tx, data.industryKey)).id : null;
      const template = await tx.businessTemplate.create({ data: { key: data.key, name: data.name, description: data.description ?? null, industryId } });
      await tx.businessTemplateVersion.create({ data: { templateId: template.id, version: 1, definition: source.definition as Prisma.InputJsonValue, createdById: actor.userId, notes: `Started from ${source.template.key} v${source.version}` } });
      await recordPlatformAudit(actor, { action: "platform.template_created", targetType: "BusinessTemplate", targetId: template.id, metadata: { key: data.key, basedOn: source.template.key } }, tx);
      return template;
    });
  }

  async updateTemplate(actor: Admin, key: string, input: unknown) {
    const { industryKey, isDefault, ...data } = parse(TemplateUpdate, input);
    return this.db.client.$transaction(async (tx) => {
      const template = await tx.businessTemplate.findUnique({ where: { key }, include: { versions: { where: { status: "PUBLISHED" }, select: { id: true } } } });
      if (!template) throw new NotFoundException("Unknown template");
      if (data.active === false && template.isDefault) throw new BadRequestException("Make another template the default before switching this one off");
      if (isDefault) {
        if (!(data.active ?? template.active) || !template.versions.length) throw new BadRequestException("Only an active template with a published version can be the default");
        await tx.businessTemplate.updateMany({ where: { isDefault: true, NOT: { id: template.id } }, data: { isDefault: false } });
      }
      const industryId = industryKey === undefined ? undefined : industryKey === null ? null : (await this.industry(tx, industryKey)).id;
      const updated = await tx.businessTemplate.update({ where: { id: template.id }, data: { ...data, ...(industryId !== undefined ? { industryId } : {}), ...(isDefault ? { isDefault: true } : {}) } });
      await recordPlatformAudit(actor, { action: "platform.template_updated", targetType: "BusinessTemplate", targetId: template.id, metadata: { key, fields: Object.keys(data), ...(isDefault ? { isDefault } : {}) } }, tx);
      return updated;
    });
  }

  /** A new draft, copied from a version of the same template (default: the latest). */
  async createVersion(actor: Admin, key: string, input: unknown) {
    const data = parse(NewVersion, input);
    return this.db.client.$transaction(async (tx) => {
      const template = await tx.businessTemplate.findUnique({ where: { key }, include: { versions: { orderBy: { version: "desc" } } } });
      if (!template) throw new NotFoundException("Unknown template");
      const source = data.fromVersion ? template.versions.find((v) => v.version === data.fromVersion) : template.versions[0];
      if (!source) throw new BadRequestException("Unknown version to copy");
      const version = await tx.businessTemplateVersion.create({ data: {
        templateId: template.id, version: (template.versions[0]?.version ?? 0) + 1,
        definition: source.definition as Prisma.InputJsonValue, createdById: actor.userId, notes: data.notes ?? `Copied from v${source.version}`,
      } });
      await recordPlatformAudit(actor, { action: "platform.template_version_created", targetType: "BusinessTemplateVersion", targetId: version.id, metadata: { key, version: version.version, from: source.version } }, tx);
      return { id: version.id, version: version.version, status: version.status };
    });
  }

  /** Saves a draft. The definition must have the right shape; catalogue problems are reported but allowed until publishing. */
  async updateVersion(actor: Admin, key: string, version: number, input: unknown) {
    const data = parse(VersionUpdate, input);
    const definition = TemplateDefinition.safeParse(data.definition);
    if (!definition.success) throw new BadRequestException({ message: "The template definition is not valid", issues: definition.error.issues });
    return this.db.client.$transaction(async (tx) => {
      const found = await this.findVersion(tx, key, version);
      if (found.status !== "DRAFT") throw new ConflictException("Published and retired versions cannot be changed. Create a new draft instead.");
      await tx.businessTemplateVersion.update({ where: { id: found.id }, data: { definition: definition.data as Prisma.InputJsonValue, ...(data.notes !== undefined ? { notes: data.notes } : {}) } });
      await recordPlatformAudit(actor, { action: "platform.template_version_updated", targetType: "BusinessTemplateVersion", targetId: found.id, metadata: { key, version } }, tx);
      return { version, problems: await this.problems(tx, definition.data) };
    });
  }

  async deleteVersion(actor: Admin, key: string, version: number) {
    await this.db.client.$transaction(async (tx) => {
      const found = await this.findVersion(tx, key, version);
      if (found.status !== "DRAFT") throw new ConflictException("Only drafts can be deleted");
      await tx.businessTemplateVersion.delete({ where: { id: found.id } });
      await recordPlatformAudit(actor, { action: "platform.template_version_deleted", targetType: "BusinessTemplateVersion", targetId: found.id, metadata: { key, version } }, tx);
    });
  }

  /**
   * Publishes a draft: it must be valid against the current catalogue. The version it replaces is
   * retired. New organisations use it from now on; existing organisations are not changed.
   */
  async publish(actor: Admin, key: string, version: number) {
    return this.db.client.$transaction(async (tx) => {
      const found = await this.findVersion(tx, key, version);
      if (found.status !== "DRAFT") throw new ConflictException("Only a draft can be published");
      const problems = await this.problems(tx, found.definition);
      if (problems.length) throw new BadRequestException({ message: `Fix these before publishing: ${problems.join("; ")}`, problems });
      const previous = await tx.businessTemplateVersion.findFirst({ where: { templateId: found.templateId, status: "PUBLISHED" }, select: { id: true, version: true } });
      if (previous) await tx.businessTemplateVersion.update({ where: { id: previous.id }, data: { status: "RETIRED" } });
      const published = await tx.businessTemplateVersion.update({ where: { id: found.id }, data: { status: "PUBLISHED", publishedAt: new Date(), publishedById: actor.userId } });
      await recordPlatformAudit(actor, { action: "platform.template_published", targetType: "BusinessTemplateVersion", targetId: found.id, metadata: { key, version, replaced: previous?.version ?? null } }, tx);
      return { version: published.version, status: published.status, replaced: previous?.version ?? null };
    });
  }

  // ---------- Helpers ----------

  private async findVersion(db: Tx | DatabaseService["client"], key: string, version: number) {
    if (!Number.isInteger(version) || version < 1) throw new NotFoundException("Unknown version");
    const found = await db.businessTemplateVersion.findFirst({
      where: { version, template: { key } },
      include: { template: { select: { key: true, name: true, isDefault: true, active: true } } },
    });
    if (!found) throw new NotFoundException("Unknown template version");
    return found;
  }

  /** Shape and catalogue problems with a definition, as readable sentences. */
  private async problems(db: Tx | DatabaseService["client"], raw: unknown) {
    const parsed = TemplateDefinition.safeParse(raw);
    if (!parsed.success) return parsed.error.issues.map((i) => `${i.path.join(".") || "definition"}: ${i.message}`);
    const catalogue = await db.platformModule.findMany({ where: { availability: { not: "RETIRED" } }, select: { key: true, core: true, dependencies: true } });
    return checkAgainstCatalogue(parsed.data, catalogue);
  }

  private async industry(tx: Tx, key: string) {
    const industry = await tx.industry.findUnique({ where: { key }, select: { id: true } });
    if (!industry) throw new BadRequestException("Unknown industry");
    return industry;
  }

  /** A template a category can point to: active, with a published version. */
  private async usableTemplate(tx: Tx, key: string) {
    const template = await tx.businessTemplate.findUnique({ where: { key }, select: { id: true, active: true, versions: { where: { status: "PUBLISHED" }, select: { id: true } } } });
    if (!template) throw new BadRequestException("Unknown template");
    if (!template.active || !template.versions.length) throw new BadRequestException("Choose an active template with a published version");
    return template;
  }
}
