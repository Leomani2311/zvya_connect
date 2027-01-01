import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Get, HttpCode, HttpException, HttpStatus, Injectable, Logger, Module, Post, Put, ServiceUnavailableException, UseGuards } from "@nestjs/common";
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
  BODY_LIMIT, DEFAULT_STARTERS, DRAFT_SYSTEM, DraftInput, DraftSchema, draftPrompt, KnowledgeInput, PLACEHOLDERS, readKnowledge, unknownPlaceholders,
  type Draft, type Knowledge, type StarterTemplate,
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

  /** The knowledge, with suggestions from sign-up (phone) for fields never filled in. */
  async get(ctx: Ctx) {
    const k = await readKnowledge(this.db.client, ctx.organisationId);
    const profile = k.version ? null : await this.db.client.organisationProfile.findUnique({ where: { organisationId: ctx.organisationId }, select: { businessPhone: true } });
    return { ...view(k), suggested: { displayName: k.organisationName, phone: profile?.businessPhone ?? null }, placeholders: PLACEHOLDERS.filter((p) => p !== "clinic_name") };
  }

  async save(ctx: Ctx, input: unknown) {
    const data = parse(KnowledgeInput, input);
    const values = {
      displayName: data.displayName ?? null, about: data.about, customers: data.customers,
      offers: data.offers as Prisma.InputJsonValue, faqs: data.faqs as Prisma.InputJsonValue, proof: data.proof as Prisma.InputJsonValue,
      tone: data.tone, avoid: data.avoid, website: data.website ?? null, bookingLink: data.bookingLink ?? null, phone: data.phone ?? null, updatedByUserId: ctx.userId,
    };
    await this.db.client.$transaction(async (tx) => {
      if (data.basedOn === 0) {
        try { await tx.companyKnowledge.create({ data: { organisationId: ctx.organisationId, ...values } }); }
        catch (e) { if ((e as { code?: string }).code === "P2002") throw stale(); throw e; }
      } else {
        const updated = await tx.companyKnowledge.updateMany({ where: { organisationId: ctx.organisationId, version: data.basedOn }, data: { ...values, version: { increment: 1 } } });
        if (!updated.count) throw stale();
      }
      await this.audit.record(ctx, { action: "knowledge.updated", objectType: "CompanyKnowledge", objectId: ctx.organisationId, metadata: {
        offers: data.offers.length, faqs: data.faqs.length, proof: data.proof.length, bookingLink: Boolean(data.bookingLink), website: Boolean(data.website),
      } }, tx);
    });
    return this.get(ctx);
  }

  /**
   * An AI draft of a message template, from the company knowledge only (no customer data is sent).
   * Nothing is saved: a person reviews it and saves it as a template. Counts against a daily cap.
   */
  async draft(ctx: Ctx, input: unknown) {
    const data = parse(DraftInput, input);
    const k = await readKnowledge(this.db.client, ctx.organisationId);
    if (!k.about.trim() && !k.offers.length) throw new BadRequestException({ code: "KNOWLEDGE_EMPTY", message: "Add what your business does, or what it offers, in Company knowledge first" });
    await this.claimDraft(ctx, data);
    let draft: Draft;
    try { draft = await drafter(DRAFT_SYSTEM, draftPrompt(k, data)); }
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
    const empty = ["booking_link", "website", "phone"].filter((p) => !needs[p] && new RegExp(`\\{\\{\\s*${p}\\s*\\}\\}`).test(body + subject));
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
      if (parsed.success && parsed.data.messageTemplates.length) return parsed.data.messageTemplates;
    }
    return DEFAULT_STARTERS;
  }
}

const stale = () => new ConflictException({ code: "KNOWLEDGE_CHANGED", message: "Someone else saved Company knowledge meanwhile: reload to see their changes" });
const view = ({ organisationName: _n, ...k }: Knowledge & { organisationName: string }) => k;

@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("companyKnowledge")
@Controller("organisations/:organisationId")
export class KnowledgeController {
  constructor(private readonly knowledge: KnowledgeService) {}
  @Get("knowledge") get(@RequestCtx() ctx: Ctx) { return this.knowledge.get(ctx); }
  @Put("knowledge") @RequirePermission("settings.manage") @Throttle({ default: { limit: 30, ttl: 60_000 } }) save(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.knowledge.save(ctx, body); }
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
