import { BadRequestException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { runAsSystem, runForTenant, type ConsentChannel, type MessagePurpose } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { decryptSecret, encryptSecret } from "../core/totp.js";
import { parse } from "../core/validation.js";
import { ProviderError, sendMsg91Sms, sendSesEmail, sendWhatsApp, type SendRequest } from "./providers.js";

const SENDABLE = ["WHATSAPP", "EMAIL", "SMS"] as const;
const Channel = z.enum(SENDABLE);
const PLACEHOLDERS = ["first_name", "full_name", "clinic_name"] as const;
const PROVIDER_FOR: Record<(typeof SENDABLE)[number], string> = { EMAIL: "SES", SMS: "MSG91", WHATSAPP: "META_CLOUD" };

type Recipient = { id: string; fullName: string; phone: string | null; phoneNormalized: string | null; email: string | null };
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
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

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
    const credentialsEnc = needs && data.credentials?.[needs] ? encryptSecret(JSON.stringify({ [needs]: data.credentials[needs] })) : undefined;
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
    }), input);
    const unknown = [...data.body.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!).filter((k) => !(PLACEHOLDERS as readonly string[]).includes(k));
    if (unknown.length) throw new BadRequestException(`Unknown placeholder ${unknown.map((u) => `{{${u}}}`).join(", ")}. Use ${PLACEHOLDERS.map((p) => `{{${p}}}`).join(", ")}`);
    if (data.channel !== "EMAIL" && !data.providerTemplate) throw new BadRequestException(data.channel === "WHATSAPP" ? "Add the approved WhatsApp template name" : "Add the DLT-approved MSG91 template ID");
    try {
      const t = await this.db.client.messageTemplate.create({ data: { organisationId: ctx.organisationId, ...data, subject: data.subject ?? null, providerTemplate: data.providerTemplate ?? null } });
      await this.audit.record(ctx, { action: "template.created", objectType: "MessageTemplate", objectId: t.id, metadata: { channel: data.channel, purpose: data.purpose } });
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
    const rows = await this.db.client.$queryRaw<Array<{ customerId: string; action: string }>>`
      SELECT DISTINCT ON ("customerId") "customerId", action::text AS action FROM "ConsentRecord"
      WHERE "organisationId" = ${organisationId}::uuid AND channel = ${channel}::"ConsentChannel" AND "customerId" = ANY(${customerIds}::uuid[])
      ORDER BY "customerId", "occurredAt" DESC, "recordedAt" DESC`;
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

  async sendOne(ctx: Ctx, input: unknown) {
    const data = parse(z.object({ customerId: z.uuid(), templateId: z.uuid() }), input);
    const [template, customer, org] = await Promise.all([
      this.db.client.messageTemplate.findFirst({ where: { organisationId: ctx.organisationId, id: data.templateId, archivedAt: null } }),
      this.db.client.customer.findFirst({ where: { organisationId: ctx.organisationId, id: data.customerId, deletedAt: null } }),
      this.db.client.organisation.findUniqueOrThrow({ where: { id: ctx.organisationId }, select: { name: true } }),
    ]);
    if (!template) throw new NotFoundException("Template not found");
    if (!customer) throw new NotFoundException("Customer not found");
    const consent = (await this.latestConsent(ctx.organisationId, template.channel, [customer.id])).get(customer.id);
    const message = await this.deliver(ctx, template, customer, org.name, consent, null);
    await this.audit.record(ctx, { action: `message.${message.status.toLowerCase()}`, objectType: "Customer", objectId: customer.id, metadata: { channel: template.channel, purpose: template.purpose, templateId: template.id } });
    return message;
  }

  /** Records the message, applies the consent gate, and calls the provider. Never throws for provider failures. */
  private async deliver(ctx: Ctx, template: { id: string; channel: ConsentChannel; purpose: MessagePurpose; subject: string | null; body: string; providerTemplate: string | null; language: string }, customer: Recipient, orgName: string, consent: string | undefined, campaignId: string | null) {
    const vars = { first_name: customer.fullName.split(/\s+/)[0] ?? customer.fullName, full_name: customer.fullName, clinic_name: orgName };
    const { text, params } = render(template.body, vars);
    const base = { organisationId: ctx.organisationId, customerId: customer.id, campaignId, templateId: template.id, channel: template.channel, purpose: template.purpose, body: text, sentByUserId: ctx.userId };
    const check = this.eligibility(customer, template.channel, template.purpose, consent);
    if (!check.eligible) return this.db.client.message.create({ data: { ...base, toAddress: customer.email ?? customer.phone ?? "-", status: "BLOCKED", blockedReason: check.reason } });
    const config = await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId: ctx.organisationId, channel: template.channel } } });
    if (!config?.active) return this.db.client.message.create({ data: { ...base, toAddress: check.to, status: "FAILED", error: `${template.channel.toLowerCase()} sending is not set up. Configure it in Settings → Messaging.` } });
    const message = await this.db.client.message.create({ data: { ...base, toAddress: check.to } });
    const req: SendRequest = { to: check.to, subject: template.subject ? render(template.subject, vars).text : null, body: text, providerTemplate: template.providerTemplate, language: template.language, params };
    try {
      const creds = config.credentialsEnc ? JSON.parse(decryptSecret(config.credentialsEnc)) : {};
      const result = template.channel === "EMAIL" ? await sendSesEmail(config.sender, req)
        : template.channel === "SMS" ? await sendMsg91Sms(config.sender, creds, req)
        : await sendWhatsApp(config.sender, creds, req);
      return this.db.client.message.update({ where: { id: message.id }, data: { status: "SENT", providerMessageId: result.providerMessageId || null } });
    } catch (e) {
      const error = e instanceof ProviderError ? e.message : "Sending failed";
      if (!(e instanceof ProviderError)) this.log.warn(`send failed: ${(e as Error).message}`);
      return this.db.client.message.update({ where: { id: message.id }, data: { status: "FAILED", error: error.slice(0, 500) } });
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

  /** Counts who would receive a campaign and why the others would be skipped, before anything is sent. */
  async previewAudience(organisationId: string, input: unknown) {
    const data = parse(z.object({ templateId: z.uuid(), audience: this.Audience.default({}) }), input);
    const template = await this.db.client.messageTemplate.findFirst({ where: { organisationId, id: data.templateId, archivedAt: null } });
    if (!template) throw new NotFoundException("Template not found");
    const customers = await this.db.client.customer.findMany({ where: this.audienceWhere(organisationId, data.audience), select: { id: true, fullName: true, phone: true, phoneNormalized: true, email: true }, take: 5000 });
    const consent = await this.latestConsent(organisationId, template.channel, customers.map((c) => c.id));
    const reasons = new Map<string, number>(); let eligible = 0;
    for (const c of customers) { const e = this.eligibility(c, template.channel, template.purpose, consent.get(c.id)); if (e.eligible) eligible++; else reasons.set(e.reason, (reasons.get(e.reason) ?? 0) + 1); }
    return { matched: customers.length, eligible, skipped: [...reasons.entries()].map(([reason, count]) => ({ reason, count })), capped: customers.length === 5000 };
  }

  listCampaigns(organisationId: string) {
    return this.db.client.campaign.findMany({ where: { organisationId }, orderBy: { createdAt: "desc" }, take: 50, include: { template: { select: { name: true, purpose: true } } } });
  }

  /** Creates the campaign and sends it in the background (≈10 messages/second); progress is visible on the campaign. */
  async startCampaign(ctx: Ctx, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(120), templateId: z.uuid(), audience: this.Audience.default({}) }), input);
    const template = await this.db.client.messageTemplate.findFirst({ where: { organisationId: ctx.organisationId, id: data.templateId, archivedAt: null } });
    if (!template) throw new NotFoundException("Template not found");
    const config = await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId: ctx.organisationId, channel: template.channel } } });
    if (!config?.active) throw new BadRequestException(`${template.channel.toLowerCase()} sending is not set up. Configure it in Settings → Messaging first.`);
    const customers = await this.db.client.customer.findMany({ where: this.audienceWhere(ctx.organisationId, data.audience), select: { id: true, fullName: true, phone: true, phoneNormalized: true, email: true }, take: 5000 });
    const campaign = await this.db.client.campaign.create({ data: { organisationId: ctx.organisationId, name: data.name, channel: template.channel, templateId: template.id, audience: data.audience, status: "SENDING", total: customers.length, createdByUserId: ctx.userId, startedAt: new Date() } });
    await this.audit.record(ctx, { action: "campaign.started", objectType: "Campaign", objectId: campaign.id, metadata: { channel: template.channel, recipients: customers.length } });
    void this.runCampaign(ctx, campaign.id, template, customers).catch(async (e) => {
      this.log.error(`campaign ${campaign.id} failed: ${(e as Error).message}`);
      await this.db.client.campaign.update({ where: { id: campaign.id }, data: { status: "FAILED", finishedAt: new Date() } }).catch(() => undefined);
    });
    return campaign;
  }

  private async runCampaign(ctx: Ctx, campaignId: string, template: Parameters<MessagingService["deliver"]>[1], customers: Recipient[]) {
    const org = await this.db.client.organisation.findUniqueOrThrow({ where: { id: ctx.organisationId }, select: { name: true } });
    const consent = await this.latestConsent(ctx.organisationId, template.channel, customers.map((c) => c.id));
    const counts = { sent: 0, failed: 0, blocked: 0 };
    for (const [i, c] of customers.entries()) {
      const m = await this.deliver(ctx, template, c, org.name, consent.get(c.id), campaignId);
      if (m.status === "SENT") counts.sent++; else if (m.status === "BLOCKED") counts.blocked++; else counts.failed++;
      if (m.status === "SENT") await new Promise((r) => setTimeout(r, 100));
      if (i % 25 === 24) await this.db.client.campaign.update({ where: { id: campaignId }, data: counts });
    }
    await this.db.client.campaign.update({ where: { id: campaignId }, data: { ...counts, status: "SENT", finishedAt: new Date() } });
  }

  // ---------- Provider webhooks (delivery status + opt-out) ----------

  /** Applies a Meta WhatsApp webhook payload: delivery statuses and STOP replies. Idempotent per event id. */
  async handleWhatsAppWebhook(payload: { entry?: Array<{ changes?: Array<{ value?: { metadata?: { phone_number_id?: string }; statuses?: Array<{ id: string; status: string }>; messages?: Array<{ id: string; from: string; text?: { body?: string } }> } }> }> }) {
    const STATUS: Record<string, "SENT" | "DELIVERED" | "READ" | "FAILED"> = { sent: "SENT", delivered: "DELIVERED", read: "READ", failed: "FAILED" };
    for (const change of payload.entry?.flatMap((e) => e.changes ?? []) ?? []) {
      const value = change.value ?? {};
      for (const s of value.statuses ?? []) {
        if (!(await this.firstTime(`${s.id}:${s.status}`))) continue;
        // System context: Meta sends one webhook for all organisations; the provider message id is unique.
        if (STATUS[s.status]) await runAsSystem(() => this.db.client.message.updateMany({ where: { providerMessageId: s.id }, data: { status: STATUS[s.status] } }));
      }
      for (const m of value.messages ?? []) {
        if (!(await this.firstTime(m.id))) continue;
        if (!/^\s*(stop|unsubscribe|stop all)\s*$/i.test(m.text?.body ?? "")) continue;
        // System context to find which organisations use this WhatsApp number; each opt-out is then written in that organisation's context.
        const configs = await runAsSystem(() => this.db.client.channelConfig.findMany({ where: { channel: "WHATSAPP", sender: value.metadata?.phone_number_id ?? "" }, select: { organisationId: true } }));
        for (const { organisationId } of configs) {
          await runForTenant(organisationId, async () => {
            const customers = await this.db.client.customer.findMany({ where: { organisationId, phoneNormalized: m.from.replace(/\D/g, ""), deletedAt: null }, select: { id: true } });
            for (const c of customers) {
              await this.db.client.consentRecord.create({ data: { organisationId, customerId: c.id, channel: "WHATSAPP", purpose: "Marketing messages", action: "WITHDRAWN", source: "WhatsApp STOP reply", occurredAt: new Date() } });
              await this.audit.record({ organisationId, userId: null }, { action: "consent.withdrawn", objectType: "Customer", objectId: c.id, metadata: { channel: "WHATSAPP", via: "STOP reply" } });
            }
          });
        }
      }
    }
  }

  /** Deduplicates provider events using the unique (provider, providerEventId) row. */
  private async firstTime(eventId: string) {
    // System context: deduplication rows are not tied to one organisation.
    try { await runAsSystem(() => this.db.client.integrationEvent.create({ data: { provider: "META_WHATSAPP", providerEventId: eventId.slice(0, 200), payloadDigest: "-", status: "PROCESSED", processedAt: new Date() } })); return true; }
    catch (e) { if ((e as { code?: string }).code === "P2002") return false; throw e; }
  }
}
