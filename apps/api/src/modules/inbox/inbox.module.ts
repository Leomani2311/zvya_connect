import { Body, ConflictException, Controller, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { z } from "zod";
import type { Prisma } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { RequireFeature } from "../core/features.js";
import { RequestCtx, type Ctx } from "../core/request-context.js";
import { SessionGuard } from "../core/session.guard.js";
import { TenantGuard } from "../core/tenant.guard.js";
import { parse } from "../core/validation.js";
import { enqueue } from "../jobs/jobs.js";
import { MessagingModule } from "../messaging/messaging.module.js";
import { MessagingService, WHATSAPP_WINDOW_MS } from "../messaging/messaging.service.js";

/**
 * Inbox: conversations with customers, one per customer and channel (WhatsApp first). Customer
 * messages arrive through the Meta webhook (MessagingService.storeInbound); staff read, reply,
 * assign and resolve here. A thread shows every message with the customer on that channel, so
 * template and campaign messages sent elsewhere appear in it too.
 */
const ListQuery = z.object({
  status: z.enum(["OPEN", "RESOLVED"]).default("OPEN"),
  view: z.enum(["all", "mine", "unassigned"]).default("all"),
  q: z.string().trim().max(100).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const Reply = z.object({ body: z.string().trim().min(1).max(4096) }).strict();
const Update = z.object({ status: z.enum(["OPEN", "RESOLVED"]).optional(), assignedUserId: z.uuid().nullable().optional() }).strict()
  .refine((v) => v.status !== undefined || v.assignedUserId !== undefined, { message: "Nothing to change" });

const THREAD_LIMIT = 200;
const notFound = () => new NotFoundException({ code: "CONVERSATION_NOT_FOUND", message: "Conversation not found" });
const windowOpen = (lastInboundAt: Date | null) => Boolean(lastInboundAt && Date.now() - lastInboundAt.getTime() <= WHATSAPP_WINDOW_MS);
const SUMMARY = {
  id: true, channel: true, status: true, unreadCount: true, lastMessageAt: true, lastInboundAt: true, resolvedAt: true,
  customer: { select: { id: true, fullName: true, phone: true, email: true, status: true, source: true } },
  assignedUser: { select: { id: true, fullName: true } },
} as const;

@Injectable()
export class InboxService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly messaging: MessagingService) {}

  private where(ctx: Ctx, f: { status?: "OPEN" | "RESOLVED"; view?: "all" | "mine" | "unassigned"; q?: string }): Prisma.ConversationWhereInput {
    return {
      organisationId: ctx.organisationId, customer: { deletedAt: null, ...(f.q ? { OR: [{ fullName: { contains: f.q, mode: "insensitive" } }, { phone: { contains: f.q } }] } : {}) },
      ...(f.status ? { status: f.status } : {}),
      ...(f.view === "mine" ? { assignedUserId: ctx.userId ?? "00000000-0000-0000-0000-000000000000" } : f.view === "unassigned" ? { assignedUserId: null } : {}),
    };
  }

  async list(ctx: Ctx, query: unknown) {
    const f = parse(ListQuery, query);
    const rows = await this.db.client.conversation.findMany({
      where: this.where(ctx, f), select: SUMMARY,
      orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }], take: f.limit + 1,
      ...(f.cursor ? { cursor: { id: f.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, f.limit);
    // The latest message of each thread, for the preview line (same customer and channel).
    const latest = page.length ? await this.db.client.$queryRaw<Array<{ customerId: string; channel: string; body: string; direction: string; status: string; createdAt: Date }>>`
      SELECT DISTINCT ON (m."customerId", m.channel) m."customerId", m.channel::text AS channel, left(m.body, 160) AS body, m.direction::text AS direction, m.status::text AS status, m."createdAt"
      FROM "Message" m WHERE m."organisationId" = ${ctx.organisationId}::uuid AND m."customerId" = ANY(${page.map((c) => c.customer.id)}::uuid[])
      ORDER BY m."customerId", m.channel, m."createdAt" DESC, m.id DESC` : [];
    const last = new Map(latest.map((m) => [`${m.customerId}:${m.channel}`, m]));
    return {
      data: page.map((c) => ({ ...c, windowOpen: windowOpen(c.lastInboundAt), last: last.get(`${c.customer.id}:${c.channel}`) ?? null })),
      nextCursor: rows.length > f.limit ? page.at(-1)?.id ?? null : null,
    };
  }

  async counts(ctx: Ctx) {
    const [open, mine, unassigned, unread] = await Promise.all([
      this.db.client.conversation.count({ where: this.where(ctx, { status: "OPEN" }) }),
      this.db.client.conversation.count({ where: this.where(ctx, { status: "OPEN", view: "mine" }) }),
      this.db.client.conversation.count({ where: this.where(ctx, { status: "OPEN", view: "unassigned" }) }),
      this.db.client.conversation.count({ where: { ...this.where(ctx, {}), unreadCount: { gt: 0 } } }),
    ]);
    return { open, mine, unassigned, unread };
  }

  private async find(ctx: Ctx, id: string) {
    const c = await this.db.client.conversation.findFirst({ where: { ...this.where(ctx, {}), id }, select: SUMMARY });
    if (!c) throw notFound();
    return c;
  }

  async get(ctx: Ctx, id: string) {
    const c = await this.find(ctx, id);
    const messages = await this.db.client.message.findMany({
      where: { organisationId: ctx.organisationId, customerId: c.customer.id, channel: c.channel },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: THREAD_LIMIT,
      select: { id: true, direction: true, body: true, status: true, error: true, blockedReason: true, purpose: true, createdAt: true, campaignId: true, template: { select: { name: true } }, sentByUserId: true },
    });
    const senderIds = [...new Set(messages.map((m) => m.sentByUserId).filter((x): x is string => Boolean(x)))];
    const senders = senderIds.length ? await this.db.client.user.findMany({ where: { id: { in: senderIds }, memberships: { some: { organisationId: ctx.organisationId } } }, select: { id: true, fullName: true } }) : [];
    const names = new Map(senders.map((u) => [u.id, u.fullName]));
    const eligibility = await this.messaging.checkEligibility(ctx.organisationId, c.customer.id, c.channel, "SERVICE");
    return {
      ...c, windowOpen: windowOpen(c.lastInboundAt),
      windowClosesAt: c.lastInboundAt ? new Date(c.lastInboundAt.getTime() + WHATSAPP_WINDOW_MS) : null,
      canReply: eligibility.eligible ? { ok: true as const } : { ok: false as const, reason: eligibility.reason },
      messages: messages.reverse().map(({ sentByUserId, ...m }) => ({ ...m, sentBy: sentByUserId ? names.get(sentByUserId) ?? null : null })),
      truncated: messages.length === THREAD_LIMIT,
    };
  }

  async markRead(ctx: Ctx, id: string) {
    await this.find(ctx, id);
    await this.db.client.conversation.updateMany({ where: { organisationId: ctx.organisationId, id }, data: { unreadCount: 0 } });
    return { ok: true };
  }

  /** A free-text reply, queued for the worker. Needs the 24-hour window open and no consent withdrawal. */
  async reply(ctx: Ctx, id: string, input: unknown) {
    const { body } = parse(Reply, input);
    const c = await this.find(ctx, id);
    if (c.channel !== "WHATSAPP") throw new ConflictException({ code: "INBOX_CHANNEL_UNSUPPORTED", message: "Replies from the Inbox are available on WhatsApp only" });
    if (!windowOpen(c.lastInboundAt)) throw new ConflictException({ code: "WHATSAPP_WINDOW_CLOSED", message: "It's been more than 24 hours since the customer's last message. WhatsApp allows only an approved template now." });
    const check = await this.messaging.checkEligibility(ctx.organisationId, c.customer.id, c.channel, "SERVICE");
    if (!check.eligible) throw new ConflictException({ code: "MESSAGE_BLOCKED", message: check.reason });
    const config = await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId: ctx.organisationId, channel: c.channel } } });
    if (!config?.active) throw new ConflictException({ code: "CHANNEL_NOT_SET_UP", message: "WhatsApp sending isn't set up. Connect it in Integrations → Messaging channels." });
    return this.db.client.$transaction(async (tx) => {
      const message = await tx.message.create({ data: {
        organisationId: ctx.organisationId, customerId: c.customer.id, conversationId: c.id, channel: c.channel, purpose: "SERVICE",
        toAddress: check.to, body, sentByUserId: ctx.userId,
      }, select: { id: true, direction: true, body: true, status: true, createdAt: true } });
      await enqueue(tx, [{ type: "message.send", organisationId: ctx.organisationId, payload: { messageId: message.id } }]);
      // Replying takes an unassigned conversation.
      await tx.conversation.updateMany({ where: { organisationId: ctx.organisationId, id: c.id }, data: { lastMessageAt: new Date(), unreadCount: 0, ...(c.assignedUser ? {} : { assignedUserId: ctx.userId }) } });
      await this.audit.record(ctx, { action: "conversation.replied", objectType: "Conversation", objectId: c.id, metadata: { channel: c.channel } }, tx);
      return message;
    });
  }

  async update(ctx: Ctx, id: string, input: unknown) {
    const data = parse(Update, input);
    const c = await this.find(ctx, id);
    if (data.assignedUserId) {
      const member = await this.db.client.membership.findFirst({ where: { organisationId: ctx.organisationId, userId: data.assignedUserId, status: "ACTIVE" }, select: { id: true } });
      if (!member) throw new ConflictException({ code: "ASSIGNEE_NOT_MEMBER", message: "Choose an active member of this workspace" });
    }
    await this.db.client.$transaction(async (tx) => {
      await tx.conversation.updateMany({ where: { organisationId: ctx.organisationId, id }, data: {
        ...(data.assignedUserId !== undefined ? { assignedUserId: data.assignedUserId } : {}),
        ...(data.status ? { status: data.status, resolvedAt: data.status === "RESOLVED" ? new Date() : null } : {}),
      } });
      if (data.assignedUserId !== undefined && data.assignedUserId !== (c.assignedUser?.id ?? null)) await this.audit.record(ctx, { action: "conversation.assigned", objectType: "Conversation", objectId: id, metadata: { assignedUserId: data.assignedUserId } }, tx);
      if (data.status && data.status !== c.status) await this.audit.record(ctx, { action: data.status === "RESOLVED" ? "conversation.resolved" : "conversation.reopened", objectType: "Conversation", objectId: id }, tx);
    });
    return this.find(ctx, id);
  }
}

const Id = new ParseUUIDPipe();

@UseGuards(SessionGuard, TenantGuard)
@RequireFeature("messaging")
@Controller("organisations/:organisationId/inbox")
export class InboxController {
  constructor(private readonly inbox: InboxService) {}
  @Get("conversations") list(@RequestCtx() ctx: Ctx, @Query() query: unknown) { return this.inbox.list(ctx, query); }
  @Get("counts") counts(@RequestCtx() ctx: Ctx) { return this.inbox.counts(ctx); }
  @Get("conversations/:id") get(@RequestCtx() ctx: Ctx, @Param("id", Id) id: string) { return this.inbox.get(ctx, id); }
  @Post("conversations/:id/read") @HttpCode(200) read(@RequestCtx() ctx: Ctx, @Param("id", Id) id: string) { return this.inbox.markRead(ctx, id); }
  @Post("conversations/:id/messages") reply(@RequestCtx() ctx: Ctx, @Param("id", Id) id: string, @Body() body: unknown) { return this.inbox.reply(ctx, id, body); }
  @Patch("conversations/:id") update(@RequestCtx() ctx: Ctx, @Param("id", Id) id: string, @Body() body: unknown) { return this.inbox.update(ctx, id, body); }
}

@Module({ imports: [MessagingModule], controllers: [InboxController], providers: [InboxService] })
export class InboxModule {}
