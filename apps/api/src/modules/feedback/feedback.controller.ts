import { createHash, timingSafeEqual } from "node:crypto";
import { BadRequestException, Body, ConflictException, Controller, Get, GoneException, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { runAsSystem, runForTenant } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { organisationFeatures, RequireFeature } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { RequirePermission } from "../core/roles.decorator.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { parse } from "../core/validation.js";
import { businessVars, FEEDBACK_STARTER } from "../knowledge/knowledge.js";
import { customerNeeds } from "../messaging/templates.js";

const Delay = z.number().int().min(0).max(720);
const SettingsInput = z.object({
  enabled: z.boolean(),
  templateId: z.uuid().nullable(),
  leadWon: z.boolean(), leadWonDelayHours: Delay,
  appointmentCompleted: z.boolean(), appointmentDelayHours: Delay,
  leadLost: z.boolean(), leadLostDelayHours: Delay,
  followUpDone: z.boolean(), followUpDelayHours: Delay,
  cooldownDays: z.number().int().min(0).max(365),
  lowRatingMax: z.number().int().min(0).max(4),
  reviewUrl: z.url({ protocol: /^https$/ }).max(500).nullable(),
}).strict();
const DEFAULTS = { enabled: false, templateId: null, leadWon: true, leadWonDelayHours: 24, appointmentCompleted: true, appointmentDelayHours: 2, leadLost: false, leadLostDelayHours: 24, followUpDone: false, followUpDelayHours: 24, cooldownDays: 30, lowRatingMax: 3, reviewUrl: null };
const ListQuery = z.object({
  days: z.coerce.number().int().min(1).max(730).default(90),
  rating: z.enum(["low", "high"]).optional(),
  customerId: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
const Answer = z.object({ t: z.string().min(20).max(100), rating: z.number().int().min(1).max(5), comment: z.string().trim().max(2000).optional() }).strict();

const templateInvalid = () => new BadRequestException({ code: "FEEDBACK_TEMPLATE_INVALID", message: "Choose a published email template that contains {{feedback_link}}" });
const linkInvalid = () => new NotFoundException({ code: "FEEDBACK_LINK_INVALID", message: "This feedback link isn't valid" });
const sha = (token: string) => createHash("sha256").update(token).digest("hex");

@Injectable()
export class FeedbackService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  // ---- Settings ----

  async settings(organisationId: string) {
    const row = await this.db.client.feedbackSettings.findUnique({ where: { organisationId } });
    const { organisationId: _o, updatedAt: _u, ...values } = row ?? { organisationId, updatedAt: null, ...DEFAULTS };
    return values;
  }

  async saveSettings(ctx: Ctx, input: unknown) {
    const data = parse(SettingsInput, input);
    if (data.templateId) await this.assertTemplate(ctx.organisationId, data.templateId);
    else if (data.enabled) throw templateInvalid();
    await this.db.client.feedbackSettings.upsert({ where: { organisationId: ctx.organisationId }, create: { organisationId: ctx.organisationId, ...data }, update: data });
    await this.audit.record(ctx, { action: "feedback.settings_updated", objectType: "FeedbackSettings", objectId: ctx.organisationId, metadata: { enabled: data.enabled, triggers: (["leadWon", "appointmentCompleted", "leadLost", "followUpDone"] as const).filter((k) => data[k]) } });
    return this.settings(ctx.organisationId);
  }

  private async assertTemplate(organisationId: string, id: string) {
    const t = await this.db.client.messageTemplate.findFirst({ where: { organisationId, id, archivedAt: null }, select: { status: true, channel: true, body: true, subject: true } });
    if (!t || t.status !== "PUBLISHED" || t.channel !== "EMAIL" || !customerNeeds(t.body, t.subject).feedback) throw templateInvalid();
  }

  /** The "How did we do?" email, added and published if it isn't there yet. */
  async starterTemplate(ctx: Ctx) {
    const existing = await this.db.client.messageTemplate.findFirst({ where: { organisationId: ctx.organisationId, starterKey: FEEDBACK_STARTER.key, archivedAt: null }, select: { id: true, name: true, status: true } });
    if (existing?.status === "PUBLISHED") return existing;
    if (existing) throw new ConflictException({ code: "FEEDBACK_TEMPLATE_DRAFT", message: `"${existing.name}" is a draft: publish it in Templates first`, templateId: existing.id });
    const clash = await this.db.client.messageTemplate.findFirst({ where: { organisationId: ctx.organisationId, name: FEEDBACK_STARTER.name }, select: { id: true } });
    if (clash) throw new ConflictException({ code: "TEMPLATE_NAME_TAKEN", message: `A template named "${FEEDBACK_STARTER.name}" already exists: choose it, or rename it first` });
    const t = await this.db.client.messageTemplate.create({ data: {
      organisationId: ctx.organisationId, name: FEEDBACK_STARTER.name, channel: "EMAIL", purpose: "SERVICE", language: FEEDBACK_STARTER.language,
      subject: FEEDBACK_STARTER.subject ?? null, body: FEEDBACK_STARTER.body, starterKey: FEEDBACK_STARTER.key,
      status: "PUBLISHED", publishedVersion: 1, publishedAt: new Date(),
    }, select: { id: true, name: true, status: true } });
    await this.audit.record(ctx, { action: "template.created", objectType: "MessageTemplate", objectId: t.id, metadata: { channel: "EMAIL", purpose: "SERVICE", starter: FEEDBACK_STARTER.key, published: true } });
    return t;
  }

  // ---- Responses ----

  /** Answers (newest first) and totals over the period. Comments are the customers' own words. */
  async list(organisationId: string, query: unknown) {
    const q = parse(ListQuery, query);
    const since = new Date(Date.now() - q.days * 86_400_000);
    const settings = await this.settings(organisationId);
    const scope = { organisationId, ...(q.customerId ? { customerId: q.customerId } : {}) };
    const [rows, sent, ratings] = await Promise.all([
      this.db.client.feedbackRequest.findMany({
        where: { ...scope, status: "ANSWERED", answeredAt: { gte: since }, ...(q.rating === "low" ? { rating: { lte: settings.lowRatingMax } } : q.rating === "high" ? { rating: { gte: 4 } } : {}) },
        orderBy: [{ answeredAt: "desc" }, { id: "desc" }], take: q.limit + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
        select: { id: true, trigger: true, rating: true, comment: true, answeredAt: true, leadId: true, appointmentId: true, followUpTaskId: true, customerId: true },
      }),
      this.db.client.feedbackRequest.count({ where: { ...scope, status: { in: ["SENT", "ANSWERED"] }, sentAt: { gte: since } } }),
      this.db.client.feedbackRequest.groupBy({ by: ["rating"], where: { ...scope, status: "ANSWERED", answeredAt: { gte: since } }, _count: { _all: true } }),
    ]);
    const page = rows.slice(0, q.limit);
    const customers = await this.db.client.customer.findMany({ where: { organisationId, id: { in: [...new Set(page.map((r) => r.customerId))] } }, select: { id: true, fullName: true } });
    const answered = ratings.reduce((n, r) => n + r._count._all, 0);
    const total = ratings.reduce((n, r) => n + (r.rating ?? 0) * r._count._all, 0);
    return {
      summary: {
        days: q.days, sent, answered, responseRate: sent ? Math.round((answered / sent) * 1000) / 10 : null,
        average: answered ? Math.round((total / answered) * 10) / 10 : null,
        distribution: [1, 2, 3, 4, 5].map((stars) => ({ stars, count: ratings.find((r) => r.rating === stars)?._count._all ?? 0 })),
      },
      data: page.map((r) => ({ ...r, customer: customers.find((c) => c.id === r.customerId) ?? null })),
      nextCursor: rows.length > q.limit ? page.at(-1)!.id : null,
    };
  }

  // ---- The customer's side (public) ----

  /** The request a link points to, checked against the token, in its organisation's context. */
  private async byLink(id: string, token: string) {
    const found = await runAsSystem(() => this.db.client.feedbackRequest.findUnique({ where: { id }, select: { organisationId: true, tokenHash: true, organisation: { select: { status: true, deletedAt: true, featureOverrides: true } } } }));
    if (!found?.tokenHash || found.organisation.status !== "ACTIVE" || found.organisation.deletedAt) throw linkInvalid();
    if (!timingSafeEqual(Buffer.from(sha(token), "hex"), Buffer.from(found.tokenHash, "hex"))) throw linkInvalid();
    if (!(await organisationFeatures(found.organisationId, found.organisation.featureOverrides)).customerFeedback) throw linkInvalid();
    return found.organisationId;
  }

  async open(id: string, token: string) {
    const organisationId = await this.byLink(id, String(token ?? ""));
    return runForTenant(organisationId, async () => {
      const r = await this.db.client.feedbackRequest.findUniqueOrThrow({ where: { id }, select: { status: true, rating: true, expiresAt: true, customerId: true } });
      const [customer, vars] = await Promise.all([
        this.db.client.customer.findFirst({ where: { organisationId, id: r.customerId }, select: { fullName: true } }),
        businessVars(this.db.client, organisationId),
      ]);
      const state = r.status === "ANSWERED" ? "ANSWERED" : r.expiresAt && r.expiresAt < new Date() ? "EXPIRED" : "OPEN";
      return { business: vars.business_name, firstName: customer?.fullName.split(/\s+/)[0] ?? null, state, rating: r.rating };
    });
  }

  async answer(id: string, input: unknown) {
    const body = parse(Answer, input);
    const organisationId = await this.byLink(id, body.t);
    return runForTenant(organisationId, async () => {
      const settings = await this.settings(organisationId);
      return this.db.client.$transaction(async (tx) => {
        const r = await tx.feedbackRequest.findUniqueOrThrow({ where: { id } });
        if (r.status === "ANSWERED") throw new ConflictException({ code: "FEEDBACK_ALREADY_ANSWERED", message: "Thanks, we already have your feedback" });
        if (r.status !== "SENT" || (r.expiresAt && r.expiresAt < new Date())) throw new GoneException({ code: "FEEDBACK_LINK_EXPIRED", message: "This feedback link has expired" });
        const claimed = await tx.feedbackRequest.updateMany({ where: { id, status: "SENT" }, data: { status: "ANSWERED", rating: body.rating, comment: body.comment || null, answeredAt: new Date() } });
        if (!claimed.count) throw new ConflictException({ code: "FEEDBACK_ALREADY_ANSWERED", message: "Thanks, we already have your feedback" });
        // A low rating becomes a follow-up for whoever owned what was closed.
        if (body.rating <= settings.lowRatingMax) {
          const origin = r.leadId ? await tx.lead.findFirst({ where: { organisationId, id: r.leadId }, select: { id: true, assignedUserId: true, branchId: true } })
            : r.appointmentId ? await tx.appointment.findFirst({ where: { organisationId, id: r.appointmentId }, select: { leadId: true, assignedUserId: true, branchId: true } }).then((a) => a && { id: a.leadId, assignedUserId: a.assignedUserId, branchId: a.branchId })
            : await tx.followUpTask.findFirst({ where: { organisationId, id: r.taskId! }, select: { leadId: true, assignedUserId: true, branchId: true } }).then((t) => t && { id: t.leadId, assignedUserId: t.assignedUserId, branchId: t.branchId });
          const customer = await tx.customer.findFirst({ where: { organisationId, id: r.customerId }, select: { fullName: true } });
          const task = await tx.followUpTask.create({ data: {
            organisationId, customerId: r.customerId, leadId: origin?.id ?? null, branchId: origin?.branchId ?? null, assignedUserId: origin?.assignedUserId ?? null,
            title: `Call ${customer?.fullName ?? "the customer"} about their ${body.rating}-star feedback`.slice(0, 180), dueAt: new Date(Date.now() + 4 * 3_600_000),
          } });
          await tx.feedbackRequest.update({ where: { id }, data: { followUpTaskId: task.id } });
        }
        await this.audit.record({ organisationId, userId: null }, { action: "feedback.answered", objectType: "FeedbackRequest", objectId: id, metadata: { rating: body.rating, trigger: r.trigger } }, tx);
        return { ok: true, reviewUrl: body.rating >= 4 ? settings.reviewUrl : null };
      });
    });
  }
}

const Id = new ParseUUIDPipe();

@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("customerFeedback")
@Controller("organisations/:organisationId/feedback")
export class FeedbackController {
  constructor(private readonly feedback: FeedbackService) {}
  @Get() list(@RequestCtx() ctx: Ctx, @Query() query: unknown) { return this.feedback.list(ctx.organisationId, query); }
  @Get("settings") settings(@RequestCtx() ctx: Ctx) { return this.feedback.settings(ctx.organisationId); }
  @Put("settings") @RequirePermission("settings.manage") save(@RequestCtx() ctx: Ctx, @Body() body: unknown) { return this.feedback.saveSettings(ctx, body); }
  @Post("template") @HttpCode(200) @RequirePermission("settings.manage") template(@RequestCtx() ctx: Ctx) { return this.feedback.starterTemplate(ctx); }
}

@Controller("public/feedback")
export class PublicFeedbackController {
  constructor(private readonly feedback: FeedbackService) {}
  @Get(":requestId") @Throttle({ default: { limit: 30, ttl: 60_000 } })
  open(@Param("requestId", new ParseUUIDPipe({ errorHttpStatusCode: 404 })) id: string, @Query("t") token: string) { return this.feedback.open(id, token); }
  @Post(":requestId") @HttpCode(200) @Throttle({ default: { limit: 10, ttl: 60_000 } })
  answer(@Param("requestId", new ParseUUIDPipe({ errorHttpStatusCode: 404 })) id: string, @Body() body: unknown) { return this.feedback.answer(id, body); }
}

@Module({ controllers: [FeedbackController, PublicFeedbackController], providers: [FeedbackService] })
export class FeedbackModule {}
