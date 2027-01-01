import { aiFileContext } from "./knowledge-files.module.js";
import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, HttpException, HttpStatus, Injectable, Logger, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, ServiceUnavailableException, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { prisma, runAsSystem, type Prisma } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { RequireFeature } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { parse } from "../core/validation.js";
import { TemplateDefinition } from "../onboarding/template-definition.js";
import {
  BODY_LIMIT, COMPANY_SIZES, DEFAULT_STARTERS, FEEDBACK_STARTER, DRAFT_SYSTEM, DraftInput, DraftSchema, draftPrompt, KNOWLEDGE_LIMITS, KnowledgeInput, PLACEHOLDERS,
  ProductInput, ProductUpdate, PublishInput, readDraft, readPublished, snapshot, StoryInput, StoryUpdate, unknownPlaceholders,
  type Draft, type StarterTemplate,
} from "./knowledge.js";

/** Writes a draft; replaced in tests. One structured-output call to Claude. */
export type Drafter = (system: string, prompt: string) => Promise<Draft>;
let client: Anthropic | undefined;
const claudeDrafter: Drafter = async (system, prompt) => {
  client ??= new Anthropic({ timeout: 60_000 });
  const response = await client.beta.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    output_config: { effort: "low", format: zodOutputFormat(DraftSchema) },
    messages: [{ role: "user", content: prompt }],
  });
  if (response.stop_reason === "refusal" || !response.parsed_output) throw new Anthropic.APIError(undefined, undefined, "The model declined this request", undefined);
  return response.parsed_output;
};
let drafter: Drafter = claudeDrafter;
export function useDrafter(fn: Drafter | null) { drafter = fn ?? claudeDrafter; }

/** AI drafts an organisation may ask for in a day (AI_DRAFTS_DAILY_LIMIT, default 30; 0 turns them off). */
export const draftDailyLimit = () => Math.max(0, Number(process.env.AI_DRAFTS_DAILY_LIMIT ?? 30) || 0);

const AddStarters = z.object({ keys: z.array(z.string().max(60)).min(1).max(20) }).strict();

@Injectable()
export class KnowledgeService {
  private readonly log = new Logger("Knowledge");
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** The draft, where it stands against what is published, and suggestions from sign-up for fields never filled in. */
  async get(ctx: Ctx) {
    const draft = await readDraft(this.db.client, ctx.organisationId);
    const profile = draft.version ? null : await this.db.client.organisationProfile.findUnique({ where: { organisationId: ctx.organisationId }, select: { businessPhone: true, industryKey: true, employeeCount: true } });
    const industry = profile ? await runAsSystem(() => prisma.industry.findUnique({ where: { key: profile.industryKey }, select: { name: true } })) : null;
    const { organisationName, ...rest } = draft;
    return {
      ...rest,
      suggested: { displayName: organisationName, phone: profile?.businessPhone ?? null, industry: industry?.name ?? null, companySize: profile ? sizeBand(profile.employeeCount) : null },
      placeholders: PLACEHOLDERS.filter((p) => p !== "clinic_name"),
      limits: KNOWLEDGE_LIMITS,
    };
  }

  /** Saves the company tab of the draft. */
  async save(ctx: Ctx, input: unknown) {
    const data = parse(KnowledgeInput, input);
    const values = {
      displayName: data.displayName ?? null, industry: data.industry, companySize: data.companySize ?? null, linkedin: data.linkedin ?? null,
      about: data.about, details: data.details, customers: data.customers, faqs: data.faqs as Prisma.InputJsonValue,
      tone: data.tone, avoid: data.avoid, website: data.website ?? null, bookingLink: data.bookingLink ?? null, phone: data.phone ?? null, updatedByUserId: ctx.userId,
    };
    await this.db.client.$transaction(async (tx) => {
      // A row may exist with version 0: made by adding a product before the company fields were saved.
      const updated = await tx.companyKnowledge.updateMany({ where: { organisationId: ctx.organisationId, version: data.basedOn }, data: { ...values, version: { increment: 1 }, revision: { increment: 1 } } });
      if (!updated.count) {
        if (data.basedOn !== 0) throw stale();
        try { await tx.companyKnowledge.create({ data: { organisationId: ctx.organisationId, ...values } }); }
        catch (e) { if ((e as { code?: string }).code === "P2002") throw stale(); throw e; }
      }
      await this.audit.record(ctx, { action: "knowledge.updated", objectType: "CompanyKnowledge", objectId: ctx.organisationId, metadata: {
        faqs: data.faqs.length, bookingLink: Boolean(data.bookingLink), website: Boolean(data.website), linkedin: Boolean(data.linkedin),
      } }, tx);
    });
    return this.get(ctx);
  }

  // ---------- Products and stories ----------

  async createProduct(ctx: Ctx, input: unknown) {
    const data = parse(ProductInput, input);
    return this.createItem(ctx, "product", (tx, position) => tx.knowledgeProduct.create({ data: { organisationId: ctx.organisationId, ...data, position }, select: { id: true } }), {});
  }

  async updateProduct(ctx: Ctx, id: string, input: unknown) {
    const { basedOn, ...data } = parse(ProductUpdate, input);
    return this.updateItem(ctx, "product", id, (tx) => tx.knowledgeProduct.updateMany({ where: { organisationId: ctx.organisationId, id, version: basedOn }, data: { ...data, version: { increment: 1 } } }),
      (tx) => tx.knowledgeProduct.count({ where: { organisationId: ctx.organisationId, id } }));
  }

  async deleteProduct(ctx: Ctx, id: string) {
    // Leads interested in it keep everything else; their product of interest is cleared.
    return this.deleteItem(ctx, "product", id, async (tx) => {
      await tx.lead.updateMany({ where: { organisationId: ctx.organisationId, productId: id }, data: { productId: null } });
      return tx.knowledgeProduct.deleteMany({ where: { organisationId: ctx.organisationId, id } });
    });
  }

  async createStory(ctx: Ctx, input: unknown) {
    const data = parse(StoryInput, input);
    return this.createItem(ctx, "story", (tx, position) => tx.knowledgeStory.create({ data: { organisationId: ctx.organisationId, ...data, position }, select: { id: true } }), { kind: data.kind });
  }

  async updateStory(ctx: Ctx, id: string, input: unknown) {
    const { basedOn, ...data } = parse(StoryUpdate, input);
    return this.updateItem(ctx, "story", id, (tx) => tx.knowledgeStory.updateMany({ where: { organisationId: ctx.organisationId, id, version: basedOn }, data: { ...data, version: { increment: 1 } } }),
      (tx) => tx.knowledgeStory.count({ where: { organisationId: ctx.organisationId, id } }));
  }

  async deleteStory(ctx: Ctx, id: string) {
    return this.deleteItem(ctx, "story", id, (tx) => tx.knowledgeStory.deleteMany({ where: { organisationId: ctx.organisationId, id } }));
  }

  /** Adds a product or story at the end of its list, within the workspace's cap (checked under a per-organisation lock). */
  private async createItem(ctx: Ctx, kind: Item, create: (tx: Prisma.TransactionClient, position: number) => Promise<{ id: string }>, meta: { kind?: string }) {
    const limit = kind === "product" ? KNOWLEDGE_LIMITS.products : KNOWLEDGE_LIMITS.stories;
    await this.db.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${ctx.organisationId}:knowledge-items`}, 0))`;
      const table = kind === "product" ? tx.knowledgeProduct : tx.knowledgeStory;
      const agg = await (table as typeof tx.knowledgeProduct).aggregate({ where: { organisationId: ctx.organisationId }, _count: true, _max: { position: true } });
      if (agg._count >= limit) throw new BadRequestException({ code: "KNOWLEDGE_LIMIT", message: `You can keep up to ${limit} ${kind === "product" ? "products" : "stories"}. Remove one first.` });
      const row = await create(tx, (agg._max.position ?? 0) + 1);
      await this.touchDraft(tx, ctx);
      await this.audit.record(ctx, { action: `knowledge.${kind}_created`, objectType: kind === "product" ? "KnowledgeProduct" : "KnowledgeStory", objectId: row.id, metadata: meta.kind ? { kind: meta.kind } : {} }, tx);
    });
    return this.get(ctx);
  }

  private async updateItem(ctx: Ctx, kind: Item, id: string, update: (tx: Prisma.TransactionClient) => Promise<{ count: number }>, exists: (tx: Prisma.TransactionClient) => Promise<number>) {
    await this.db.client.$transaction(async (tx) => {
      const updated = await update(tx);
      if (!updated.count) {
        if (await exists(tx)) throw stale();
        throw notFound(kind);
      }
      await this.touchDraft(tx, ctx);
      await this.audit.record(ctx, { action: `knowledge.${kind}_updated`, objectType: kind === "product" ? "KnowledgeProduct" : "KnowledgeStory", objectId: id }, tx);
    });
    return this.get(ctx);
  }

  private async deleteItem(ctx: Ctx, kind: Item, id: string, remove: (tx: Prisma.TransactionClient) => Promise<{ count: number }>) {
    await this.db.client.$transaction(async (tx) => {
      if (!(await remove(tx)).count) throw notFound(kind);
      await this.touchDraft(tx, ctx);
      await this.audit.record(ctx, { action: `knowledge.${kind}_deleted`, objectType: kind === "product" ? "KnowledgeProduct" : "KnowledgeStory", objectId: id }, tx);
    });
    return this.get(ctx);
  }

  /** Marks the draft changed (revision + 1); makes the row, with company fields never saved (version 0), if there is none. */
  private async touchDraft(tx: Prisma.TransactionClient, ctx: Ctx) {
    await tx.companyKnowledge.upsert({
      where: { organisationId: ctx.organisationId },
      create: { organisationId: ctx.organisationId, version: 0, updatedByUserId: ctx.userId },
      update: { revision: { increment: 1 }, updatedByUserId: ctx.userId },
    });
  }

  // ---------- Publishing ----------

  /**
   * Publishes the draft as it was when the person looked at it (basedOn: its revision). From then on
   * templates and AI use it. Each publication is kept and never changed.
   */
  async publish(ctx: Ctx, input: unknown) {
    const { basedOn } = parse(PublishInput, input);
    const version = await this.db.client.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ revision: number; publishedRevision: number }>>`
        SELECT "revision", "publishedRevision" FROM "CompanyKnowledge" WHERE "organisationId" = ${ctx.organisationId}::uuid FOR UPDATE`;
      const row = locked[0];
      if (!row) throw new BadRequestException({ code: "KNOWLEDGE_EMPTY", message: "There is nothing to publish yet: fill in Company knowledge first" });
      if (row.revision !== basedOn) throw stale();
      if (row.publishedRevision === row.revision) throw new ConflictException({ code: "KNOWLEDGE_PUBLISHED", message: "This version is already published" });
      const draft = await readDraft(tx, ctx.organisationId);
      const last = await tx.knowledgePublication.findFirst({ where: { organisationId: ctx.organisationId }, orderBy: { version: "desc" }, select: { version: true } });
      const next = (last?.version ?? 0) + 1;
      await tx.knowledgePublication.create({ data: { organisationId: ctx.organisationId, version: next, revision: row.revision, content: snapshot(draft) as Prisma.InputJsonValue, publishedByUserId: ctx.userId } });
      await tx.companyKnowledge.update({ where: { organisationId: ctx.organisationId }, data: { publishedRevision: row.revision } });
      await this.audit.record(ctx, { action: "knowledge.published", objectType: "CompanyKnowledge", objectId: ctx.organisationId, metadata: { version: next, revision: row.revision, products: draft.products.length, stories: draft.stories.length } }, tx);
      return next;
    });
    this.log.log({ msg: "knowledge published", organisationId: ctx.organisationId, version });
    return this.get(ctx);
  }

  /**
   * An AI draft of a message template, from the company knowledge only (no customer data is sent).
   * Nothing is saved: a person reviews it and saves it as a template. Counts against a daily cap.
   */
  async draft(ctx: Ctx, input: unknown) {
    const data = parse(DraftInput, input);
    const k = await readPublished(this.db.client, ctx.organisationId);
    if (!k || (!k.about.trim() && !k.products.length)) throw new BadRequestException({ code: "KNOWLEDGE_EMPTY", message: k ? "Add what your business does, or what it offers, in Company knowledge and publish it first" : "Publish Company knowledge first: AI drafts use only what is published" });
    if (data.productId && !k.products.some((p) => p.id === data.productId)) throw new BadRequestException({ code: "KNOWLEDGE_MISSING", message: "That product isn't in your published Company knowledge" });
    await this.claimDraft(ctx, data);
    let draft: Draft;
    const documents = await aiFileContext(this.db.client, ctx.organisationId);
    try { draft = await drafter(DRAFT_SYSTEM, documents ? `${draftPrompt(k, data)}\n\n${documents}` : draftPrompt(k, data)); }
    catch (e) {
      if (e instanceof Anthropic.AuthenticationError || (e instanceof Anthropic.AnthropicError && !(e instanceof Anthropic.APIError))) throw new ServiceUnavailableException("AI drafts are not set up: add ANTHROPIC_API_KEY to the API server's environment.");
      if (e instanceof Anthropic.RateLimitError) throw new ServiceUnavailableException("AI drafts are busy. Try again in a minute.");
      if (e instanceof Anthropic.APIError) throw new ServiceUnavailableException(`The AI draft failed (${e.status ?? "network"}). Try again later.`);
      throw e;
    }
    // Checked like a template a person typed: known placeholders only, and only ones with a value.
    const subject = data.channel === "EMAIL" ? draft.subject.trim().slice(0, 200) : "";
    const body = draft.body.trim();
    const unknown = unknownPlaceholders(body, subject);
    const needs = { booking_link: k.bookingLink, website: k.website, phone: k.phone } as Record<string, string | null>;
    needs.product_name = data.productId ?? null;
    const empty = ["booking_link", "website", "phone", "product_name"].filter((p) => !needs[p] && new RegExp(`\\{\\{\\s*${p}\\s*\\}\\}`).test(body + subject));
    if (!body || body.length > BODY_LIMIT[data.channel] || unknown.length || empty.length || /\[[^\]]{1,40}\]/.test(body)) {
      this.log.warn({ msg: "unusable AI draft", organisationId: ctx.organisationId, length: body.length, unknown, empty });
      throw new BadGatewayException({ code: "DRAFT_UNUSABLE", message: "The draft didn't follow the rules for templates. Try again, or rephrase what the message is for." });
    }
    return { name: draft.name.trim().slice(0, 120) || "AI draft", subject: subject || null, body, notes: draft.notes.slice(0, 3).map((n) => n.slice(0, 300)), channel: data.channel, purpose: data.purpose };
  }

  /** Counts a draft against today's cap (the day's "template.ai_drafted" entries, under a per-organisation lock). */
  private async claimDraft(ctx: Ctx, data: z.infer<typeof DraftInput>) {
    const limit = draftDailyLimit();
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const used = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${ctx.organisationId}:ai-drafts`}, 0))`;
      const count = await tx.auditLog.count({ where: { organisationId: ctx.organisationId, action: "template.ai_drafted", createdAt: { gte: dayStart } } });
      if (count >= limit) return count;
      await this.audit.record(ctx, { action: "template.ai_drafted", objectType: "Organisation", objectId: ctx.organisationId, metadata: { channel: data.channel, purpose: data.purpose, dailyLimit: limit } }, tx);
      return count;
    });
    if (used >= limit) throw new HttpException(limit ? `Your organisation has used today's ${limit} AI drafts. The limit resets at midnight UTC.` : "AI drafts are turned off for this server.", HttpStatus.TOO_MANY_REQUESTS);
  }

  // ---------- Starter templates ----------

  /** The business template's starter messages (or the neutral set), and which are added already. */
  async starters(ctx: Ctx) {
    const list = await this.starterList(ctx.organisationId);
    const added = await this.db.client.messageTemplate.findMany({ where: { organisationId: ctx.organisationId, starterKey: { in: list.map((s) => s.key) } }, select: { starterKey: true } });
    const have = new Set(added.map((a) => a.starterKey));
    return list.map((s) => ({ ...s, added: have.has(s.key), needsApproval: s.channel !== "EMAIL" }));
  }

  /** Adds chosen email starters as templates (once each; a name already used is refused). */
  async addStarters(ctx: Ctx, input: unknown) {
    const { keys } = parse(AddStarters, input);
    const list = await this.starterList(ctx.organisationId);
    const chosen = keys.map((key) => list.find((s) => s.key === key));
    if (chosen.some((c) => !c)) throw new BadRequestException("Unknown starter template");
    const needsApproval = chosen.filter((c) => c!.channel !== "EMAIL");
    if (needsApproval.length) throw new BadRequestException(`${needsApproval[0]!.name} needs the provider's approved template name: add it from Messaging instead`);
    const names = await this.db.client.messageTemplate.findMany({ where: { organisationId: ctx.organisationId, name: { in: chosen.map((c) => c!.name) }, OR: [{ starterKey: null }, { starterKey: { notIn: keys } }] }, select: { name: true } });
    if (names.length) throw new ConflictException(`A template named "${names[0]!.name}" already exists: rename it first`);
    const result = await this.db.client.messageTemplate.createMany({ data: chosen.map((t) => ({ organisationId: ctx.organisationId, name: t!.name, channel: t!.channel, purpose: t!.purpose, subject: t!.subject ?? null, body: t!.body, language: t!.language, starterKey: t!.key })), skipDuplicates: true });
    await this.audit.record(ctx, { action: "template.starters_added", objectType: "MessageTemplate", metadata: { keys, added: result.count } });
    return { added: result.count, starters: await this.starters(ctx) };
  }

  private async starterList(organisationId: string): Promise<StarterTemplate[]> {
    const profile = await this.db.client.organisationProfile.findUnique({ where: { organisationId }, select: { templateVersionId: true } });
    if (profile) {
      const version = await runAsSystem(() => prisma.businessTemplateVersion.findUnique({ where: { id: profile.templateVersionId }, select: { definition: true } }));
      const parsed = TemplateDefinition.safeParse(version?.definition);
      // The feedback request is offered with every business template's starters.
      if (parsed.success && parsed.data.messageTemplates.length) return parsed.data.messageTemplates.some((t) => t.key === FEEDBACK_STARTER.key) ? parsed.data.messageTemplates : [...parsed.data.messageTemplates, FEEDBACK_STARTER];
    }
    return DEFAULT_STARTERS;
  }
}

type Item = "product" | "story";
const stale = () => new ConflictException({ code: "KNOWLEDGE_CHANGED", message: "Someone else changed Company knowledge meanwhile: reload to see their changes" });
const notFound = (kind: Item) => new NotFoundException({ code: "KNOWLEDGE_ITEM_NOT_FOUND", message: kind === "product" ? "That product no longer exists" : "That story no longer exists" });
/** The head-count band for a number of employees. */
export const sizeBand = (employees: number): (typeof COMPANY_SIZES)[number] =>
  employees <= 10 ? "1-10" : employees <= 50 ? "11-50" : employees <= 200 ? "51-200" : employees <= 500 ? "201-500" : employees <= 1000 ? "501-1000" : "1000+";
const Id = new ParseUUIDPipe();

@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("companyKnowledge")
@Controller("organisations/:organisationId")
export class KnowledgeController {
  constructor(private readonly knowledge: KnowledgeService) {}
  @Get("knowledge") get(@RequestCtx() ctx: Ctx) { return this.knowledge.get(ctx); }
  @Put("knowledge") @RequirePermission("settings.manage") @Throttle({ default: { limit: 30, ttl: 60_000 } }) save(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.knowledge.save(ctx, body); }
  @Post("knowledge/publish") @HttpCode(200) @RequirePermission("settings.manage") @Throttle({ default: { limit: 10, ttl: 60_000 } }) publish(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.knowledge.publish(ctx, body); }
  @Post("knowledge/products") @RequirePermission("settings.manage") @Throttle({ default: { limit: 60, ttl: 60_000 } }) createProduct(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.knowledge.createProduct(ctx, body); }
  @Patch("knowledge/products/:itemId") @RequirePermission("settings.manage") @Throttle({ default: { limit: 60, ttl: 60_000 } }) updateProduct(@RequestCtx() ctx: Ctx, @Param("itemId", Id) id: string, @Body() body: unknown) { return this.knowledge.updateProduct(ctx, id, body); }
  @Delete("knowledge/products/:itemId") @RequirePermission("settings.manage") deleteProduct(@RequestCtx() ctx: Ctx, @Param("itemId", Id) id: string) { return this.knowledge.deleteProduct(ctx, id); }
  @Post("knowledge/stories") @RequirePermission("settings.manage") @Throttle({ default: { limit: 60, ttl: 60_000 } }) createStory(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.knowledge.createStory(ctx, body); }
  @Patch("knowledge/stories/:itemId") @RequirePermission("settings.manage") @Throttle({ default: { limit: 60, ttl: 60_000 } }) updateStory(@RequestCtx() ctx: Ctx, @Param("itemId", Id) id: string, @Body() body: unknown) { return this.knowledge.updateStory(ctx, id, body); }
  @Delete("knowledge/stories/:itemId") @RequirePermission("settings.manage") deleteStory(@RequestCtx() ctx: Ctx, @Param("itemId", Id) id: string) { return this.knowledge.deleteStory(ctx, id); }
  @Post("messaging/templates/draft") @HttpCode(200) @RequireFeature("messaging") @RequirePermission("campaigns.manage") @Throttle({ default: { limit: 10, ttl: 60_000 } }) draft(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.knowledge.draft(ctx, body); }
}

/** Starter templates need messaging only (not Company knowledge). */
@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("messaging")
@Controller("organisations/:organisationId/messaging/starters")
export class StarterTemplatesController {
  constructor(private readonly knowledge: KnowledgeService) {}
  @Get() @RequirePermission("campaigns.manage") list(@RequestCtx() ctx: Ctx) { return this.knowledge.starters(ctx); }
  @Post() @RequirePermission("campaigns.manage") @Throttle({ default: { limit: 20, ttl: 60_000 } }) add(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.knowledge.addStarters(ctx, body); }
}

@Module({ controllers: [KnowledgeController, StarterTemplatesController], providers: [KnowledgeService] })
export class KnowledgeModule {}
