import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { z } from "zod";
import { runAsSystem, type ChannelConfig, type ConsentChannel, type MessagePurpose, type MessageStatus, type Prisma } from "@zyva/database";
import { normalizePhone } from "../crm/crm.service.js";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { decryptSecret, encryptSecret } from "../core/crypto.js";
import { parse } from "../core/validation.js";
import { enqueue, RetryLater, YIELDED, type JobContext } from "../jobs/jobs.js";
import { sleep } from "../jobs/relay.js";
import { businessVars, missingKnowledge, PLACEHOLDERS, unknownPlaceholders, type BusinessVars } from "../knowledge/knowledge.js";
import { ProviderError, sendMsg91Sms, sendSesEmail, sendWhatsApp, type SendRequest, type SendResult } from "./providers.js";

const SENDABLE = ["WHATSAPP", "EMAIL", "SMS"] as const;
const Channel = z.enum(SENDABLE);
const PROVIDER_FOR: Record<(typeof SENDABLE)[number], string> = { EMAIL: "SES", SMS: "MSG91", WHATSAPP: "META_CLOUD" };

type Recipient = { id: string; fullName: string; phone: string | null; phoneNormalized: string | null; email: string | null };
const RECIPIENT = { id: true, fullName: true, phone: true, phoneNormalized: true, email: true } as const;
type Template = { id: string; purpose: MessagePurpose; subject: string | null; body: string; providerTemplate: string | null; language: string };
const PAGE = 1000;
const campaignLeaseSeconds = () => Number(process.env.CAMPAIGN_LEASE_SECONDS ?? 120);
const campaignSendGapMs = () => Number(process.env.CAMPAIGN_SEND_GAP_MS ?? 100);

/** The provider calls; replaced in tests. */
export type Providers = {
  email: (sender: string, req: SendRequest) => Promise<SendResult>;
  sms: (sender: string, creds: { authKey: string }, req: SendRequest) => Promise<SendResult>;
  whatsapp: (phoneNumberId: string, creds: { accessToken: string }, req: SendRequest) => Promise<SendResult>;
};
export const MESSAGE_PROVIDERS = Symbol("MESSAGE_PROVIDERS");
const realProviders: Providers = { email: sendSesEmail, sms: sendMsg91Sms, whatsapp: sendWhatsApp };
type Eligibility = { eligible: true; to: string } | { eligible: false; reason: string };

/** Fill {{placeholders}}; returns the text plus the values in order of appearance (for provider templates). */
export function render(text: string, vars: Record<string, string>) {
  const params: string[] = [];
  const out = text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => { const v = vars[key] ?? ""; params.push(v); return v; });
  return { text: out, params };
}

@Injectable()
export class MessagingService {
  private readonly log = new Logger("Messaging");
  readonly providers: Providers;
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, @Optional() @Inject(MESSAGE_PROVIDERS) providers?: Providers) {
    this.providers = providers ?? realProviders;
  }

  // ---------- Channel settings ----------

  async listChannels(organisationId: string) {
    const configs = await this.db.client.channelConfig.findMany({ where: { organisationId } });
    const byChannel = new Map(configs.map((c) => [c.channel, c]));
    return SENDABLE.map((channel) => {
      const c = byChannel.get(channel);
      return { channel, provider: PROVIDER_FOR[channel], configured: Boolean(c && (channel === "EMAIL" || c.credentialsEnc)), active: c?.active ?? false, sender: c?.sender ?? null, hasCredentials: Boolean(c?.credentialsEnc) };
    });
  }

  /** Save sender + credentials for a channel. Credentials are encrypted; they are never returned by the API. */
  async saveChannel(ctx: Ctx, input: unknown) {
    const data = parse(z.object({
      channel: Channel, sender: z.string().trim().min(1).max(200), active: z.boolean().default(true),
      credentials: z.object({ authKey: z.string().min(8).max(200).optional(), accessToken: z.string().min(20).max(1000).optional() }).optional(),
    }), input);
    if (data.channel === "EMAIL" && !z.email().safeParse(data.sender).success) throw new BadRequestException("For email, the sender is a verified from-address");
    const needs = data.channel === "SMS" ? "authKey" : data.channel === "WHATSAPP" ? "accessToken" : null;
    const existing = await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId: ctx.organisationId, channel: data.channel } } });
    if (needs && !data.credentials?.[needs] && !existing?.credentialsEnc) throw new BadRequestException(needs === "authKey" ? "Enter the MSG91 auth key" : "Enter the WhatsApp Cloud API access token");
    const credentialsEnc = needs && data.credentials?.[needs] ? encryptSecret("channel-credentials", JSON.stringify({ [needs]: data.credentials[needs] })) : undefined;
    const saved = await this.db.client.channelConfig.upsert({
      where: { organisationId_channel: { organisationId: ctx.organisationId, channel: data.channel } },
      create: { organisationId: ctx.organisationId, channel: data.channel, provider: PROVIDER_FOR[data.channel], sender: data.sender, active: data.active, credentialsEnc: credentialsEnc ?? null },
      update: { sender: data.sender, active: data.active, ...(credentialsEnc ? { credentialsEnc } : {}) },
    });
    await this.audit.record(ctx, { action: "channel.configured", objectType: "ChannelConfig", objectId: saved.id, metadata: { channel: data.channel, credentialsChanged: Boolean(credentialsEnc) } });
    return (await this.listChannels(ctx.organisationId)).find((c) => c.channel === data.channel);
  }

  // ---------- Templates ----------

  listTemplates(organisationId: string) {
    return this.db.client.messageTemplate.findMany({ where: { organisationId, archivedAt: null }, orderBy: { name: "asc" } });
  }

  async createTemplate(ctx: Ctx, input: unknown) {
    const data = parse(z.object({
      name: z.string().trim().min(1).max(120), channel: Channel, purpose: z.enum(["MARKETING", "SERVICE"]),
      subject: z.string().trim().max(200).optional(), body: z.string().trim().min(1).max(4000),
      providerTemplate: z.string().trim().max(120).optional(), language: z.string().trim().min(2).max(10).default("en"),
      /** Set when the text came from an AI draft (Company knowledge) that the person reviewed. */
      aiDrafted: z.boolean().default(false),
    }), input);
    const unknown = unknownPlaceholders(data.body, data.subject);
    if (unknown.length) throw new BadRequestException(`Unknown placeholder ${unknown.map((u) => `{{${u}}}`).join(", ")}. Use ${PLACEHOLDERS.filter((p) => p !== "clinic_name").map((p) => `{{${p}}}`).join(", ")}`);
    if (data.channel !== "EMAIL" && !data.providerTemplate) throw new BadRequestException(data.channel === "WHATSAPP" ? "Add the approved WhatsApp template name" : "Add the DLT-approved MSG91 template ID");
    try {
      const t = await this.db.client.messageTemplate.create({ data: { organisationId: ctx.organisationId, ...data, subject: data.subject ?? null, providerTemplate: data.providerTemplate ?? null } });
      await this.audit.record(ctx, { action: "template.created", objectType: "MessageTemplate", objectId: t.id, metadata: { channel: data.channel, purpose: data.purpose, aiDrafted: data.aiDrafted } });
      return t;
    } catch (e) { if ((e as { code?: string }).code === "P2002") throw new BadRequestException("A template with that name already exists"); throw e; }
  }

  async archiveTemplate(ctx: Ctx, id: string) {
    const r = await this.db.client.messageTemplate.updateMany({ where: { organisationId: ctx.organisationId, id }, data: { archivedAt: new Date() } });
    if (!r.count) throw new NotFoundException();
  }

  // ---------- Consent gate ----------

  /**
   * Latest consent event per customer for one channel, for many customers in ONE query
   * (DISTINCT ON picks the newest row per customer), returned as a Map for O(1) lookups.
   */
  private async latestConsent(organisationId: string, channel: ConsentChannel, customerIds: string[]) {
    if (!customerIds.length) return new Map<string, string>();
    // A customer's consent history includes that of customers merged into them (Customer.mergedIntoId).
    const rows = await this.db.client.$queryRaw<Array<{ customerId: string; action: string }>>`
      SELECT DISTINCT ON (f.root) f.root AS "customerId", r.action::text AS action
      FROM (
        SELECT c.id AS root, c.id FROM "Customer" c WHERE c."organisationId" = ${organisationId}::uuid AND c.id = ANY(${customerIds}::uuid[])
        UNION ALL
        SELECT c."mergedIntoId", c.id FROM "Customer" c WHERE c."organisationId" = ${organisationId}::uuid AND c."mergedIntoId" = ANY(${customerIds}::uuid[])
      ) f
      JOIN "ConsentRecord" r ON r."organisationId" = ${organisationId}::uuid AND r."customerId" = f.id
      WHERE r.channel = ${channel}::"ConsentChannel"
      ORDER BY f.root, r."occurredAt" DESC, r."recordedAt" DESC`;
    return new Map(rows.map((r) => [r.customerId, r.action]));
  }

  /** Marketing needs a current GRANTED consent on the channel; service messages are blocked only after a withdrawal. */
  private eligibility(c: Recipient, channel: ConsentChannel, purpose: MessagePurpose, consent: string | undefined): Eligibility {
    const to = channel === "EMAIL" ? c.email : c.phoneNormalized;
    if (!to) return { eligible: false, reason: channel === "EMAIL" ? "No email address" : "No phone number" };
    if (consent === "WITHDRAWN") return { eligible: false, reason: "Customer withdrew consent on this channel" };
    if (purpose === "MARKETING" && consent !== "GRANTED") return { eligible: false, reason: "No marketing consent recorded for this channel" };
    return { eligible: true, to };
  }

  async checkEligibility(organisationId: string, customerId: string, channel: ConsentChannel, purpose: MessagePurpose) {
    const customer = await this.db.client.customer.findFirst({ where: { organisationId, id: customerId, deletedAt: null } });
    if (!customer) throw new NotFoundException();
    const consent = (await this.latestConsent(organisationId, channel, [customerId])).get(customerId);
    return this.eligibility(customer, channel, purpose, consent);
  }

  // ---------- Sending ----------

  private notSetUp = (channel: ConsentChannel) => `${channel.toLowerCase()} sending is not set up. Configure it in Settings → Messaging.`;
  private vars = (customer: { fullName: string }, biz: BusinessVars) => ({ first_name: customer.fullName.split(/\s+/)[0] ?? customer.fullName, full_name: customer.fullName, ...biz, clinic_name: biz.business_name });

  /** Refuses a template that needs something Company knowledge does not have (a booking link …). */
  private assertKnowledge(template: { subject: string | null; body: string }, biz: BusinessVars) {
    const missing = missingKnowledge(biz, template.body, template.subject);
    if (missing.length) throw new BadRequestException({ code: "KNOWLEDGE_MISSING", message: `This template uses ${missing.join(" and ")}: add ${missing.length > 1 ? "them" : "it"} in Company knowledge first` });
  }

  /**
   * Queues a 1:1 message; the worker sends it (job message.send). The consent gate is checked here,
   * so a blocked message is reported at once, and again by the worker just before sending.
   */
  async sendOne(ctx: Ctx, input: unknown) {
    const data = parse(z.object({ customerId: z.uuid(), templateId: z.uuid() }), input);
    const [template, customer, org] = await Promise.all([
      this.db.client.messageTemplate.findFirst({ where: { organisationId: ctx.organisationId, id: data.templateId, archivedAt: null } }),
      this.db.client.customer.findFirst({ where: { organisationId: ctx.organisationId, id: data.customerId, deletedAt: null } }),
      businessVars(this.db.client, ctx.organisationId),
    ]);
    if (!template) throw new NotFoundException("Template not found");
    if (!customer) throw new NotFoundException("Customer not found");
    this.assertKnowledge(template, org);
    const consent = (await this.latestConsent(ctx.organisationId, template.channel, [customer.id])).get(customer.id);
    const check = this.eligibility(customer, template.channel, template.purpose, consent);
    const base = { organisationId: ctx.organisationId, customerId: customer.id, templateId: template.id, channel: template.channel, purpose: template.purpose, body: render(template.body, this.vars(customer, org)).text, sentByUserId: ctx.userId };
    const config = check.eligible ? await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId: ctx.organisationId, channel: template.channel } } }) : null;
    const message = await this.db.client.$transaction(async (tx) => {
      const created = !check.eligible
        ? await tx.message.create({ data: { ...base, toAddress: customer.email ?? customer.phone ?? "-", status: "BLOCKED", blockedReason: check.reason } })
        : !config?.active
          ? await tx.message.create({ data: { ...base, toAddress: check.to, status: "FAILED", error: this.notSetUp(template.channel) } })
          : await tx.message.create({ data: { ...base, toAddress: check.to } });
      if (created.status === "QUEUED") await enqueue(tx, [{ type: "message.send", organisationId: ctx.organisationId, payload: { messageId: created.id } }]);
      await this.audit.record(ctx, { action: `message.${created.status.toLowerCase()}`, objectType: "Customer", objectId: customer.id, metadata: { channel: template.channel, purpose: template.purpose, templateId: template.id } }, tx);
      return created;
    });
    return message;
  }

  /** Worker (job message.send): sends one queued 1:1 message. Running it twice sends at most once. */
  async sendQueuedMessage(messageId: string) {
    const message = await this.db.client.message.findFirst({ where: { id: messageId }, include: { template: true } });
    if (!message || message.status !== "QUEUED") return;
    const { organisationId } = message;
    const [customer, org, config] = await Promise.all([
      this.db.client.customer.findFirst({ where: { organisationId, id: message.customerId, deletedAt: null }, select: RECIPIENT }),
      businessVars(this.db.client, organisationId),
      this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId, channel: message.channel } } }),
    ]);
    const consent = customer ? (await this.latestConsent(organisationId, message.channel, [customer.id])).get(customer.id) : undefined;
    await this.sendMessage(message, message.template, customer, org, consent, config);
  }

  /**
   * Sends one QUEUED message: the consent gate at send time, then a claim (sendStartedAt), then the
   * provider. A message already claimed when it arrives here was interrupted mid-send: it is marked
   * FAILED, not sent again, because the provider may already have delivered it and a duplicate text to
   * a patient is worse than a missing one. Returns the final status, or null if another run claimed it.
   */
  private async sendMessage(
    message: { id: string; channel: ConsentChannel; purpose: MessagePurpose; sendStartedAt: Date | null },
    template: Template | null, customer: Recipient | null, biz: BusinessVars, consent: string | undefined, config: ChannelConfig | null,
  ): Promise<MessageStatus | null> {
    const finish = async (data: { status: MessageStatus; error?: string; blockedReason?: string; providerMessageId?: string | null }) => {
      await this.db.client.message.updateMany({ where: { id: message.id, status: "QUEUED" }, data });
      return data.status;
    };
    if (message.sendStartedAt) return finish({ status: "FAILED", error: "Sending was interrupted by a restart and was not repeated, to avoid a duplicate message. Check with the customer if needed." });
    if (!template) return finish({ status: "FAILED", error: "The template no longer exists" });
    if (!customer) return finish({ status: "BLOCKED", blockedReason: "Customer was deleted" });
    const check = this.eligibility(customer, message.channel, message.purpose, consent);
    if (!check.eligible) return finish({ status: "BLOCKED", blockedReason: check.reason });
    if (!config?.active) return finish({ status: "FAILED", error: this.notSetUp(message.channel) });
    const missing = missingKnowledge(biz, template.body, template.subject);
    if (missing.length) return finish({ status: "FAILED", error: `The template uses ${missing.join(" and ")}, which Company knowledge no longer has` });
    const vars = this.vars(customer, biz);
    const { text, params } = render(template.body, vars);
    const claimed = await this.db.client.message.updateMany({ where: { id: message.id, status: "QUEUED", sendStartedAt: null }, data: { sendStartedAt: new Date(), toAddress: check.to, body: text } });
    if (!claimed.count) return null;
    const req: SendRequest = { to: check.to, subject: template.subject ? render(template.subject, vars).text : null, body: text, providerTemplate: template.providerTemplate, language: template.language, params };
    try {
      const creds = config.credentialsEnc ? JSON.parse(decryptSecret("channel-credentials", config.credentialsEnc)) : {};
      const result = message.channel === "EMAIL" ? await this.providers.email(config.sender, req)
        : message.channel === "SMS" ? await this.providers.sms(config.sender, creds, req)
        : await this.providers.whatsapp(config.sender, creds, req);
      return await finish({ status: "SENT", providerMessageId: result.providerMessageId || null });
    } catch (e) {
      const error = e instanceof ProviderError ? e.message : "Sending failed";
      if (!(e instanceof ProviderError)) this.log.warn({ msg: "send failed", messageId: message.id, error: (e as Error).message });
      return finish({ status: "FAILED", error: error.slice(0, 500) });
    }
  }

  listForCustomer(organisationId: string, customerId: string) {
    return this.db.client.message.findMany({ where: { organisationId, customerId }, orderBy: { createdAt: "desc" }, take: 50, include: { template: { select: { name: true } } } });
  }

  // ---------- Campaigns ----------

  private audienceWhere(organisationId: string, audience: { sources?: string[]; statuses?: Array<"PROSPECT" | "ACTIVE" | "INACTIVE"> }) {
    return { organisationId, deletedAt: null, ...(audience.sources?.length ? { source: { in: audience.sources } } : {}), ...(audience.statuses?.length ? { status: { in: audience.statuses } } : {}) };
  }
  private readonly Audience = z.object({ sources: z.array(z.string().max(80)).max(30).optional(), statuses: z.array(z.enum(["PROSPECT", "ACTIVE", "INACTIVE"])).max(3).optional() });

  /** Every customer in the audience, a page at a time (there is no upper limit on audience size). */
  private async *audiencePages(organisationId: string, audience: z.infer<MessagingService["Audience"]>) {
    let cursor: string | undefined;
    for (;;) {
      const page = await this.db.client.customer.findMany({ where: this.audienceWhere(organisationId, audience), select: RECIPIENT, orderBy: { id: "asc" }, take: PAGE, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });
      if (page.length) yield page;
      if (page.length < PAGE) return;
      cursor = page[page.length - 1]!.id;
    }
  }

  /** Counts who would receive a campaign and why the others would be skipped, before anything is sent. */
  async previewAudience(organisationId: string, input: unknown) {
    const data = parse(z.object({ templateId: z.uuid(), audience: this.Audience.default({}) }), input);
    const template = await this.db.client.messageTemplate.findFirst({ where: { organisationId, id: data.templateId, archivedAt: null } });
    if (!template) throw new NotFoundException("Template not found");
    const reasons = new Map<string, number>(); let eligible = 0, matched = 0;
    for await (const customers of this.audiencePages(organisationId, data.audience)) {
      matched += customers.length;
      const consent = await this.latestConsent(organisationId, template.channel, customers.map((c) => c.id));
      for (const c of customers) { const e = this.eligibility(c, template.channel, template.purpose, consent.get(c.id)); if (e.eligible) eligible++; else reasons.set(e.reason, (reasons.get(e.reason) ?? 0) + 1); }
    }
    // `capped` stays for API compatibility: the whole audience is always counted now.
    return { matched, eligible, skipped: [...reasons.entries()].map(([reason, count]) => ({ reason, count })), capped: false };
  }

  listCampaigns(organisationId: string) {
    return this.db.client.campaign.findMany({ where: { organisationId }, orderBy: { createdAt: "desc" }, take: 50, include: { template: { select: { name: true, purpose: true } } } });
  }

  /** Creates the campaign and queues it (job campaign.run); the worker sends it and updates its progress. */
  async startCampaign(ctx: Ctx, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(120), templateId: z.uuid(), audience: this.Audience.default({}) }), input);
    const template = await this.db.client.messageTemplate.findFirst({ where: { organisationId: ctx.organisationId, id: data.templateId, archivedAt: null } });
    if (!template) throw new NotFoundException("Template not found");
    const config = await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId: ctx.organisationId, channel: template.channel } } });
    if (!config?.active) throw new BadRequestException(`${template.channel.toLowerCase()} sending is not set up. Configure it in Settings → Messaging first.`);
    this.assertKnowledge(template, await businessVars(this.db.client, ctx.organisationId));
    // An estimate for the progress bar; the worker sets the exact number when it fixes the recipient list.
    const total = await this.db.client.customer.count({ where: this.audienceWhere(ctx.organisationId, data.audience) });
    return this.db.client.$transaction(async (tx) => {
      const campaign = await tx.campaign.create({ data: { organisationId: ctx.organisationId, name: data.name, channel: template.channel, templateId: template.id, audience: data.audience, status: "SENDING", total, createdByUserId: ctx.userId, startedAt: new Date() } });
      await enqueue(tx, [{ type: "campaign.run", organisationId: ctx.organisationId, payload: { campaignId: campaign.id } }]);
      await this.audit.record(ctx, { action: "campaign.started", objectType: "Campaign", objectId: campaign.id, metadata: { channel: template.channel, recipients: total } }, tx);
      return campaign;
    });
  }

  /**
   * Worker (job campaign.run). States: SENDING (recipients not yet fixed) → SENDING with
   * recipientsReadyAt (one QUEUED message per recipient) → SENT. Only the worker holding the
   * campaign's lease sends; the lease is renewed after every batch, so if that worker dies another
   * one takes over once it lapses and continues with the messages still QUEUED. A run that finds
   * the campaign finished does nothing, so the job can be delivered any number of times.
   */
  async runCampaign(campaignId: string, job: JobContext): Promise<void | typeof YIELDED> {
    const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    const claimed = await this.db.client.$executeRaw`
      UPDATE "Campaign" SET "leaseOwner" = ${owner}, "leaseUntil" = now() + make_interval(secs => ${campaignLeaseSeconds()})
      WHERE id = ${campaignId}::uuid AND status = 'SENDING' AND ("leaseUntil" IS NULL OR "leaseUntil" < now())`;
    if (!claimed) {
      const current = await this.db.client.campaign.findFirst({ where: { id: campaignId }, select: { status: true } });
      if (!current || current.status !== "SENDING") return; // already finished: nothing to do
      throw new RetryLater("campaign is being sent by another worker", campaignLeaseSeconds());
    }
    try {
      const campaign = await this.db.client.campaign.findFirstOrThrow({ where: { id: campaignId }, include: { template: true } });
      const { organisationId } = campaign;
      const org = await businessVars(this.db.client, organisationId);
      if (!campaign.recipientsReadyAt) await this.fixRecipients(campaign, org);
      for (;;) {
        if (job.signal.aborted) { await this.releaseCampaign(campaignId, owner); return YIELDED; }
        const batch = await this.db.client.message.findMany({ where: { organisationId, campaignId, status: "QUEUED" }, orderBy: { id: "asc" }, take: 50, select: { id: true, customerId: true, channel: true, purpose: true, sendStartedAt: true } });
        if (!batch.length) break;
        const ids = batch.map((m) => m.customerId);
        // Read at send time: consent withdrawn or a channel switched off after the campaign started is respected.
        const [customers, consent, config] = await Promise.all([
          this.db.client.customer.findMany({ where: { organisationId, id: { in: ids }, deletedAt: null }, select: RECIPIENT }),
          this.latestConsent(organisationId, campaign.channel, ids),
          this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId, channel: campaign.channel } } }),
        ]);
        const byId = new Map(customers.map((c) => [c.id, c]));
        let progressed = 0;
        for (const m of batch) {
          if (job.signal.aborted) break;
          const status = await this.sendMessage(m, campaign.template, byId.get(m.customerId) ?? null, org, consent.get(m.customerId), config);
          if (status) progressed++;
          if (status === "SENT") await sleep(campaignSendGapMs()); // ≈10 messages a second per campaign
        }
        await this.db.client.campaign.update({ where: { id: campaignId }, data: await this.campaignCounts(organisationId, campaignId) });
        const renewed = await this.db.client.$executeRaw`
          UPDATE "Campaign" SET "leaseUntil" = now() + make_interval(secs => ${campaignLeaseSeconds()}) WHERE id = ${campaignId}::uuid AND "leaseOwner" = ${owner}`;
        if (!renewed) throw new RetryLater("lost the campaign lease to another worker", campaignLeaseSeconds());
        if (!progressed && !job.signal.aborted) throw new RetryLater("no message in the batch could be claimed");
      }
      await this.db.client.campaign.updateMany({ where: { id: campaignId, leaseOwner: owner }, data: { ...await this.campaignCounts(organisationId, campaignId), status: "SENT", finishedAt: new Date(), leaseOwner: null, leaseUntil: null } });
      this.log.log({ msg: "campaign sent", campaignId, organisationId });
    } catch (e) {
      await this.releaseCampaign(campaignId, owner).catch(() => undefined);
      throw e;
    }
  }

  /** One QUEUED message per recipient, written a page at a time; safe to repeat (unique per campaign and customer). */
  private async fixRecipients(campaign: { id: string; organisationId: string; channel: ConsentChannel; audience: Prisma.JsonValue; createdByUserId: string | null; template: Template }, biz: BusinessVars) {
    const audience = this.Audience.safeParse(campaign.audience ?? {});
    const { organisationId, template } = campaign;
    for await (const customers of this.audiencePages(organisationId, audience.success ? audience.data : {})) {
      await this.db.client.message.createMany({ skipDuplicates: true, data: customers.map((c) => ({
        organisationId, customerId: c.id, campaignId: campaign.id, templateId: template.id, channel: campaign.channel, purpose: template.purpose,
        toAddress: (campaign.channel === "EMAIL" ? c.email : c.phoneNormalized) ?? "-", body: render(template.body, this.vars(c, biz)).text, sentByUserId: campaign.createdByUserId,
      })) });
    }
    const total = await this.db.client.message.count({ where: { organisationId, campaignId: campaign.id } });
    await this.db.client.campaign.update({ where: { id: campaign.id }, data: { total, recipientsReadyAt: new Date() } });
  }

  private async campaignCounts(organisationId: string, campaignId: string) {
    const rows = await this.db.client.message.groupBy({ by: ["status"], where: { organisationId, campaignId }, _count: { _all: true } });
    const n = (s: MessageStatus) => rows.find((r) => r.status === s)?._count._all ?? 0;
    return { sent: n("SENT") + n("DELIVERED") + n("READ"), failed: n("FAILED"), blocked: n("BLOCKED") };
  }

  private releaseCampaign(campaignId: string, owner: string) {
    return this.db.client.campaign.updateMany({ where: { id: campaignId, leaseOwner: owner }, data: { leaseOwner: null, leaseUntil: null } });
  }

  // ---------- Provider webhooks (delivery status + opt-out) ----------

  /**
   * Applies a Meta WhatsApp webhook payload: delivery statuses and STOP replies.
   *
   * Each event is applied in one transaction together with its deduplication row, so an event is
   * either fully applied and remembered, or not remembered and applied again when Meta retries
   * (a failure answers 500, and Meta redelivers). Statuses only move forward
   * (sent → delivered → read; failed only before read), so late or out-of-order updates are ignored.
   */
  async handleWhatsAppWebhook(input: unknown) {
    const parsed = WhatsAppPayload.safeParse(input);
    if (!parsed.success) {
      // Signed by Meta but not a shape we use: acknowledge, so Meta does not retry it forever.
      this.log.warn(`Ignored a WhatsApp webhook payload: ${parsed.error.issues.slice(0, 3).map((x) => `${x.path.join(".")} ${x.message}`).join("; ")}`);
      return { applied: 0, duplicates: 0, ignored: true };
    }
    let applied = 0, duplicates = 0;
    for (const change of parsed.data.entry.flatMap((e) => e.changes)) {
      const value = change.value;
      for (const s of value.statuses) {
        const status = WHATSAPP_STATUS[s.status];
        if (!status) continue;
        // System context: Meta sends one webhook for all organisations; the provider message id is unique.
        const done = await this.applyOnce(`status:${s.id}:${s.status}`, (tx) =>
          tx.message.updateMany({ where: { providerMessageId: s.id, status: { in: MAY_BECOME[status] } }, data: { status } }));
        if (done) applied++; else duplicates++;
      }
      for (const m of value.messages) {
        if (!STOP_WORDS.test(m.text?.body ?? "")) continue;
        const phone = normalizePhone(m.from);
        if (!phone) continue;
        const done = await this.applyOnce(`message:${m.id}`, async (tx) => {
          // Organisations that use this WhatsApp number; the opt-out is recorded in each of them.
          const configs = await tx.channelConfig.findMany({ where: { channel: "WHATSAPP", sender: value.metadata.phone_number_id }, select: { organisationId: true } });
          for (const { organisationId } of configs) {
            const customers = await tx.customer.findMany({ where: { organisationId, phoneNormalized: phone, deletedAt: null }, select: { id: true } });
            for (const c of customers) {
              await tx.consentRecord.create({ data: { organisationId, customerId: c.id, channel: "WHATSAPP", purpose: "Marketing messages", action: "WITHDRAWN", source: "WhatsApp STOP reply", occurredAt: new Date(Number(m.timestamp) * 1000 || Date.now()) } });
              await this.audit.record({ organisationId, userId: null }, { action: "consent.withdrawn", objectType: "Customer", objectId: c.id, metadata: { channel: "WHATSAPP", via: "STOP reply" } }, tx);
            }
          }
        });
        if (done) applied++; else duplicates++;
      }
    }
    return { applied, duplicates };
  }

  /** Runs the effect and records the event id in one system transaction; false if the event was already applied. */
  private async applyOnce(eventId: string, effect: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    try {
      await runAsSystem(() => this.db.client.$transaction(async (tx) => {
        await tx.integrationEvent.create({ data: { provider: "META_WHATSAPP", providerEventId: eventId.slice(0, 200), payloadDigest: "-", status: "PROCESSED", processedAt: new Date() } });
        await effect(tx);
      }));
      return true;
    } catch (e) {
      if ((e as { code?: string }).code === "P2002") return false;
      throw e;
    }
  }
}

const WHATSAPP_STATUS: Record<string, "SENT" | "DELIVERED" | "READ" | "FAILED"> = { sent: "SENT", delivered: "DELIVERED", read: "READ", failed: "FAILED" };
/** Statuses a message may move from, for each new status. READ is final; FAILED cannot follow READ. */
export const MAY_BECOME: Record<"SENT" | "DELIVERED" | "READ" | "FAILED", MessageStatus[]> = {
  SENT: ["QUEUED"],
  DELIVERED: ["QUEUED", "SENT"],
  READ: ["QUEUED", "SENT", "DELIVERED"],
  FAILED: ["QUEUED", "SENT", "DELIVERED"],
};
const STOP_WORDS = /^\s*(stop|unsubscribe|stop all)\s*$/i;
const WhatsAppPayload = z.object({
  entry: z.array(z.object({
    changes: z.array(z.object({
      value: z.object({
        metadata: z.object({ phone_number_id: z.string().min(1).max(64) }),
        statuses: z.array(z.object({ id: z.string().min(1).max(200), status: z.string().max(40) })).max(1000).default([]),
        messages: z.array(z.object({ id: z.string().min(1).max(200), from: z.string().min(5).max(32), timestamp: z.string().max(20).optional(), text: z.object({ body: z.string().max(4096) }).optional() })).max(1000).default([]),
      }),
    })).max(100).default([]),
  })).max(100),
});
