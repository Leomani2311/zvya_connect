import { markFirstContact } from "../crm/first-contact.js";
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { z } from "zod";
import { Prisma, runAsSystem, type ChannelConfig, type ConsentChannel, type MessagePurpose, type MessageStatus } from "@zyva/database";
import { normalizePhone } from "../crm/crm.service.js";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { decryptSecret, encryptSecret } from "../core/crypto.js";
import { parse } from "../core/validation.js";
import { enqueue, RetryLater, YIELDED, type JobContext } from "../jobs/jobs.js";
import { sleep } from "../jobs/relay.js";
import { businessContext, missingKnowledge, placeholdersIn, type BusinessVars } from "../knowledge/knowledge.js";
import {
  checkContent, contentOf, customerMissing, customerNeeds, emailHtml, emailText, formatAppointment, isSendable, render, SAMPLE_CUSTOMER, SENDABLE,
  TemplateContent, TemplateRuleError, type SendableChannel,
} from "./templates.js";
import { ProviderError, sendMsg91Sms, sendSesEmail, sendWhatsApp, sendWhatsAppText, verifyWhatsAppNumber, type SendRequest, type SendResult } from "./providers.js";

const Channel = z.enum(SENDABLE);
const PROVIDER_FOR: Record<(typeof SENDABLE)[number], string> = { EMAIL: "SES", SMS: "MSG91", WHATSAPP: "META_CLOUD" };

type Recipient = { id: string; fullName: string; phone: string | null; phoneNormalized: string | null; email: string | null; companyName: string | null };
const RECIPIENT = { id: true, fullName: true, phone: true, phoneNormalized: true, email: true, companyName: true } as const;
type Template = { id: string; purpose: MessagePurpose; subject: string | null; body: string; providerTemplate: string | null; language: string; richText: boolean; productId: string | null };
/** What Company knowledge gives a template: business placeholders and published product names. */
type Business = { vars: BusinessVars; productNames: Map<string, string> };
/** Per customer: their company and next appointment, when the template uses them. */
type CustomerVars = { company_name?: string; appointment_date?: string; feedback_link?: string };
/** What the stored copy of a message shows instead of a live feedback link. */
const FEEDBACK_LINK_STORED = "[feedback link]";
/** How long a feedback link works. */
export const FEEDBACK_LINK_DAYS = 30;
export const feedbackLink = (requestId: string, token: string) => `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/feedback?id=${requestId}&t=${encodeURIComponent(token)}`;
class FeedbackRace extends Error {}
const PAGE = 1000;
const campaignLeaseSeconds = () => Number(process.env.CAMPAIGN_LEASE_SECONDS ?? 120);
const campaignSendGapMs = () => Number(process.env.CAMPAIGN_SEND_GAP_MS ?? 100);

/** The provider calls; replaced in tests. */
export type Providers = {
  email: (sender: string, req: SendRequest) => Promise<SendResult>;
  sms: (sender: string, creds: { authKey: string }, req: SendRequest) => Promise<SendResult>;
  whatsapp: (phoneNumberId: string, creds: { accessToken: string }, req: SendRequest) => Promise<SendResult>;
  /** Inbox free-text reply. Optional so test doubles may leave it out (the reply then fails, never reaching Meta). */
  whatsappText?: (phoneNumberId: string, creds: { accessToken: string }, req: { to: string; body: string }) => Promise<SendResult>;
  /** Whether the token controls the phone-number ID. Optional for test doubles: without it a number is never verified. */
  verifyWhatsApp?: (phoneNumberId: string, creds: { accessToken: string }) => Promise<boolean>;
};
/** Meta allows free-text WhatsApp replies for this long after the customer's last message. */
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MESSAGE_PROVIDERS = Symbol("MESSAGE_PROVIDERS");
const realProviders: Providers = { email: sendSesEmail, sms: sendMsg91Sms, whatsapp: sendWhatsApp, whatsappText: sendWhatsAppText, verifyWhatsApp: verifyWhatsAppNumber };
type Eligibility = { eligible: true; to: string } | { eligible: false; reason: string };

export { render } from "./templates.js";
const ListQuery = z.object({ sendable: z.enum(["true", "false"]).optional() });
const Revision = z.object({ basedOn: z.number().int().min(1) }).strict();
const UpdateInput = TemplateContent.extend({ basedOn: z.number().int().min(1) }).strict();
const PreviewInput = z.object({
  channel: z.enum(["WHATSAPP", "EMAIL", "SMS", "LINKEDIN", "CALL"]), subject: z.string().max(200).nullable().optional(), body: z.string().max(4000),
  richText: z.boolean().default(false), productId: z.uuid().nullable().optional(), customerId: z.uuid().optional(),
}).strict();
const templateInvalid = (e: unknown) => { if (e instanceof TemplateRuleError) return new BadRequestException({ code: "TEMPLATE_INVALID", message: e.message }); return e; };
const nameTaken = () => new BadRequestException({ code: "TEMPLATE_NAME_TAKEN", message: "A template with that name already exists" });
const templateChanged = () => new ConflictException({ code: "TEMPLATE_CHANGED", message: "Someone else changed this template meanwhile: reload to see their changes" });

type TemplateChannelName = "WHATSAPP" | "EMAIL" | "SMS" | "LINKEDIN" | "CALL";
const PrismaNull = Prisma.DbNull;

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
      return { channel, provider: PROVIDER_FOR[channel], configured: Boolean(c && (channel === "EMAIL" || c.credentialsEnc)), active: c?.active ?? false, sender: c?.sender ?? null, hasCredentials: Boolean(c?.credentialsEnc), ...(channel === "WHATSAPP" ? { verified: Boolean(c?.verifiedAt) } : {}) };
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
    // WhatsApp: Meta must confirm that this token controls the number before customer replies are
    // routed here. Re-checked whenever the number or token changes; kept otherwise.
    let verifiedAt: Date | null | undefined;
    if (data.channel === "WHATSAPP") {
      const unchanged = existing?.verifiedAt && existing.sender === data.sender && !credentialsEnc;
      if (unchanged) verifiedAt = existing.verifiedAt;
      else {
        const token = data.credentials?.accessToken ?? (existing?.credentialsEnc ? (JSON.parse(decryptSecret("channel-credentials", existing.credentialsEnc)) as { accessToken?: string }).accessToken : undefined);
        verifiedAt = token && this.providers.verifyWhatsApp && await this.providers.verifyWhatsApp(data.sender, { accessToken: token }) ? new Date() : null;
      }
    }
    const write = (v: Date | null | undefined) => this.db.client.channelConfig.upsert({
      where: { organisationId_channel: { organisationId: ctx.organisationId, channel: data.channel } },
      create: { organisationId: ctx.organisationId, channel: data.channel, provider: PROVIDER_FOR[data.channel], sender: data.sender, active: data.active, credentialsEnc: credentialsEnc ?? null, ...(v !== undefined ? { verifiedAt: v } : {}) },
      update: { sender: data.sender, active: data.active, ...(credentialsEnc ? { credentialsEnc } : {}), ...(v !== undefined ? { verifiedAt: v } : {}) },
    });
    let verifyError: string | undefined;
    let saved;
    try { saved = await write(verifiedAt); }
    catch (e) {
      // Another workspace already has this number verified: save the channel, but leave it unverified.
      if ((e as { code?: string }).code !== "P2002" || !verifiedAt) throw e;
      saved = await write(null); verifiedAt = null; verifyError = "WHATSAPP_NUMBER_IN_USE";
    }
    if (data.channel === "WHATSAPP" && !verifiedAt && !verifyError) verifyError = "WHATSAPP_NUMBER_NOT_VERIFIED";
    await this.audit.record(ctx, { action: "channel.configured", objectType: "ChannelConfig", objectId: saved.id, metadata: { channel: data.channel, credentialsChanged: Boolean(credentialsEnc), ...(data.channel === "WHATSAPP" ? { verified: Boolean(verifiedAt) } : {}) } });
    const channel = (await this.listChannels(ctx.organisationId)).find((c) => c.channel === data.channel);
    return verifyError ? { ...channel, verifyError } : channel;
  }

  // ---------- Templates ----------

  /** Templates in use (archived ones are left out). `sendable=true`: only published WhatsApp, email and SMS templates. */
  listTemplates(organisationId: string, query: unknown = {}) {
    const { sendable } = parse(ListQuery, query);
    return this.db.client.messageTemplate.findMany({
      where: { organisationId, archivedAt: null, ...(sendable === "true" ? { status: "PUBLISHED" as const, channel: { in: [...SENDABLE] } } : {}) },
      orderBy: { name: "asc" },
    });
  }

  async getTemplate(organisationId: string, id: string) {
    const t = await this.db.client.messageTemplate.findFirst({ where: { organisationId, id, archivedAt: null } });
    if (!t) throw new NotFoundException({ code: "TEMPLATE_NOT_FOUND", message: "Template not found" });
    return t;
  }

  /**
   * Adds a template. By default it is published at once (as before the editor); `publish: false`
   * saves it as a draft, which cannot be sent until it is published.
   */
  async createTemplate(ctx: Ctx, input: unknown) {
    const { publish, aiDrafted, ...rest } = parse(TemplateContent.extend({
      /** Set when the text came from an AI draft (Company knowledge) that the person reviewed. */
      aiDrafted: z.boolean().default(false),
      publish: z.boolean().default(true),
    }).strict(), input);
    let content: TemplateContent;
    try { content = checkContent(rest, publish); } catch (e) { throw templateInvalid(e); }
    try {
      const t = await this.db.client.messageTemplate.create({ data: {
        organisationId: ctx.organisationId, ...content, aiDrafted,
        ...(publish ? { status: "PUBLISHED" as const, publishedVersion: 1, publishedAt: new Date() } : { status: "DRAFT" as const, publishedVersion: 0 }),
      } });
      await this.audit.record(ctx, { action: "template.created", objectType: "MessageTemplate", objectId: t.id, metadata: { channel: t.channel, purpose: t.purpose, aiDrafted, published: publish } });
      return t;
    } catch (e) { if ((e as { code?: string }).code === "P2002") throw nameTaken(); throw e; }
  }

  /**
   * Saves edits. A draft template is changed in place; a published one keeps sending its published
   * text, and the edits wait in `draft` until they are published. Its channel is fixed once published
   * (WhatsApp and SMS text is tied to the provider's approval): duplicate it to change the channel.
   */
  async updateTemplate(ctx: Ctx, id: string, input: unknown) {
    const { basedOn, ...rest } = parse(UpdateInput, input);
    const current = await this.getTemplate(ctx.organisationId, id);
    if (current.revision !== basedOn) throw templateChanged();
    let content: TemplateContent;
    try { content = checkContent(rest, false); } catch (e) { throw templateInvalid(e); }
    if (current.status === "PUBLISHED" && content.channel !== current.channel) throw new BadRequestException({ code: "TEMPLATE_CHANNEL_LOCKED", message: "A published template keeps its channel: duplicate it to use another channel" });
    const other = await this.db.client.messageTemplate.findFirst({ where: { organisationId: ctx.organisationId, name: content.name, NOT: { id } }, select: { id: true } });
    if (other) throw nameTaken();
    const data = current.status === "DRAFT" ? { ...content } : { draft: content as Prisma.InputJsonValue };
    try {
      const updated = await this.db.client.messageTemplate.updateMany({ where: { organisationId: ctx.organisationId, id, revision: basedOn, archivedAt: null }, data: { ...data, revision: { increment: 1 } } });
      if (!updated.count) throw templateChanged();
    } catch (e) { if ((e as { code?: string }).code === "P2002") throw nameTaken(); throw e; }
    await this.audit.record(ctx, { action: "template.updated", objectType: "MessageTemplate", objectId: id, metadata: { status: current.status } });
    return this.getTemplate(ctx.organisationId, id);
  }

  /** Publishes a draft template, or a published template's edits. Not while a campaign is sending it. */
  async publishTemplate(ctx: Ctx, id: string, input: unknown) {
    const { basedOn } = parse(Revision, input);
    const version = await this.db.client.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "MessageTemplate" WHERE "organisationId" = ${ctx.organisationId}::uuid AND id = ${id}::uuid AND "archivedAt" IS NULL FOR UPDATE`;
      if (!rows.length) throw new NotFoundException({ code: "TEMPLATE_NOT_FOUND", message: "Template not found" });
      const t = await tx.messageTemplate.findUniqueOrThrow({ where: { id } });
      if (t.revision !== basedOn) throw templateChanged();
      if (t.status === "PUBLISHED" && !t.draft) throw new ConflictException({ code: "TEMPLATE_PUBLISHED", message: "There are no changes to publish" });
      let content: TemplateContent;
      try { content = checkContent(contentOf(t), true); } catch (e) { throw templateInvalid(e); }
      if (await tx.campaign.count({ where: { organisationId: ctx.organisationId, templateId: id, status: "SENDING" } })) {
        throw new ConflictException({ code: "TEMPLATE_IN_USE", message: "A campaign is sending this template: publish once it has finished" });
      }
      const next = t.status === "DRAFT" ? 1 : t.publishedVersion + 1;
      try {
        await tx.messageTemplate.update({ where: { id }, data: { ...content, draft: PrismaNull, status: "PUBLISHED", publishedVersion: next, publishedAt: new Date(), revision: { increment: 1 } } });
      } catch (e) { if ((e as { code?: string }).code === "P2002") throw nameTaken(); throw e; }
      await this.audit.record(ctx, { action: "template.published", objectType: "MessageTemplate", objectId: id, metadata: { version: next, channel: content.channel } }, tx);
      return next;
    });
    this.log.log({ msg: "template published", organisationId: ctx.organisationId, templateId: id, version });
    return this.getTemplate(ctx.organisationId, id);
  }

  /** Drops a published template's unpublished edits. */
  async discardTemplateDraft(ctx: Ctx, id: string, input: unknown) {
    const { basedOn } = parse(Revision, input);
    const t = await this.getTemplate(ctx.organisationId, id);
    if (t.status !== "PUBLISHED" || !t.draft) throw new ConflictException({ code: "TEMPLATE_NO_DRAFT", message: "There are no unpublished changes to discard" });
    const updated = await this.db.client.messageTemplate.updateMany({ where: { organisationId: ctx.organisationId, id, revision: basedOn }, data: { draft: PrismaNull, revision: { increment: 1 } } });
    if (!updated.count) throw templateChanged();
    await this.audit.record(ctx, { action: "template.draft_discarded", objectType: "MessageTemplate", objectId: id });
    return this.getTemplate(ctx.organisationId, id);
  }

  /** A new draft template with the same content (the unpublished edits, if any), named "Copy of …". */
  async duplicateTemplate(ctx: Ctx, id: string) {
    const source = await this.getTemplate(ctx.organisationId, id);
    const content = contentOf(source);
    const base = `Copy of ${content.name}`.slice(0, 110);
    const taken = new Set((await this.db.client.messageTemplate.findMany({ where: { organisationId: ctx.organisationId, name: { startsWith: base } }, select: { name: true } })).map((t) => t.name));
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
    try {
      const t = await this.db.client.messageTemplate.create({ data: { organisationId: ctx.organisationId, ...content, name, status: "DRAFT", publishedVersion: 0 } });
      await this.audit.record(ctx, { action: "template.duplicated", objectType: "MessageTemplate", objectId: t.id, metadata: { from: id } });
      return t;
    } catch (e) { if ((e as { code?: string }).code === "P2002") throw nameTaken(); throw e; }
  }

  /**
   * Deletes a template from use. It is archived, not removed (messages and campaigns refer to it),
   * and renamed so that its name can be used again.
   */
  async archiveTemplate(ctx: Ctx, id: string) {
    const t = await this.getTemplate(ctx.organisationId, id);
    const r = await this.db.client.messageTemplate.updateMany({ where: { organisationId: ctx.organisationId, id, archivedAt: null }, data: { archivedAt: new Date(), name: `${t.name.slice(0, 96)} (deleted ${id.slice(0, 8)})`, revision: { increment: 1 } } });
    if (!r.count) throw new NotFoundException({ code: "TEMPLATE_NOT_FOUND", message: "Template not found" });
    await this.audit.record(ctx, { action: "template.archived", objectType: "MessageTemplate", objectId: id, metadata: { channel: t.channel } });
  }

  /**
   * The text a template gives, for the editor's live preview and for copying LinkedIn messages and
   * call scripts: for a real customer of the organisation, or for a sample one. Placeholders without a
   * value stay as {{…}} and are listed in `missing`. Nothing is sent or saved.
   */
  async previewTemplate(ctx: Ctx, input: unknown) {
    const data = parse(PreviewInput, input);
    const customer = data.customerId
      ? await this.db.client.customer.findFirst({ where: { organisationId: ctx.organisationId, id: data.customerId, deletedAt: null }, select: RECIPIENT })
      : null;
    if (data.customerId && !customer) throw new NotFoundException({ code: "CUSTOMER_NOT_FOUND", message: "Customer not found" });
    const business = await this.business(ctx.organisationId);
    const template = { subject: data.subject ?? null, body: data.body, productId: data.productId ?? null };
    const needs = customerNeeds(template.body, template.subject);
    const person = customer ?? { id: "", fullName: SAMPLE_CUSTOMER.fullName, companyName: SAMPLE_CUSTOMER.companyName };
    const personVars = customer
      ? (await this.customerVars(ctx.organisationId, [customer], needs)).get(customer.id) ?? {}
      : { company_name: SAMPLE_CUSTOMER.companyName, appointment_date: formatAppointment(new Date(Date.now() + 2 * 86_400_000), await this.orgTimeZone(ctx.organisationId)), feedback_link: `${process.env.WEB_ORIGIN ?? "http://localhost:3000"}/feedback?id=sample` };
    const vars = this.vars(person, business, template, personVars);
    const missing = [
      ...missingKnowledge(business.vars, template.body, template.subject).map((m) => `Company knowledge has no ${m.replace(/^an? /, "")}`),
      ...(placeholdersIn(template.body, template.subject).includes("product_name") && !vars.product_name ? [template.productId ? "The product isn't in your published Company knowledge" : "No product chosen for {{product_name}}"] : []),
      ...(customer ? [customerMissing(needs, personVars)].filter((m): m is string => Boolean(m)) : []),
    ];
    const body = render(template.body, vars, true).text;
    const rich = data.channel === "EMAIL" && data.richText;
    return {
      subject: data.channel === "EMAIL" && template.subject ? render(template.subject, vars, true).text : null,
      text: rich ? emailText(body) : body,
      html: rich ? emailHtml(body) : null,
      missing,
      customer: customer ? { id: customer.id, fullName: customer.fullName } : null,
      copyOnly: !isSendable(data.channel),
    };
  }

  /** The message text as stored: plain, with a rich-text email's marks removed. */
  private bodyText(template: { body: string; richText: boolean }, vars: Record<string, string>) {
    const text = render(template.body, vars).text;
    return template.richText ? emailText(text) : text;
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
  private vars = (customer: { fullName: string; companyName?: string | null }, business: Business, template: { productId: string | null }, extra: CustomerVars = {}) => ({
    first_name: customer.fullName.split(/\s+/)[0] ?? customer.fullName, full_name: customer.fullName, customer_name: customer.fullName,
    ...business.vars, clinic_name: business.vars.business_name,
    product_name: template.productId ? business.productNames.get(template.productId) ?? "" : "",
    company_name: extra.company_name ?? customer.companyName ?? "", appointment_date: extra.appointment_date ?? "", feedback_link: extra.feedback_link ?? "",
  });

  private business = (organisationId: string): Promise<Business> => businessContext(this.db.client, organisationId);

  private async orgTimeZone(organisationId: string) {
    return (await this.db.client.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { timezone: true } })).timezone;
  }

  /**
   * Each customer's company and next appointment (scheduled or confirmed, still to come), in one query,
   * for the templates that use them. The appointment is written in its branch's time zone.
   */
  private async customerVars(organisationId: string, customers: Array<{ id: string; companyName: string | null }>, needs: ReturnType<typeof customerNeeds>) {
    const out = new Map<string, CustomerVars>(customers.map((c) => [c.id, needs.company && c.companyName ? { company_name: c.companyName } : {}]));
    if (needs.appointment && customers.length) {
      const tz = await this.orgTimeZone(organisationId);
      const rows = await this.db.client.$queryRaw<Array<{ customerId: string; startsAt: Date; timezone: string | null }>>`
        SELECT DISTINCT ON (a."customerId") a."customerId", a."startsAt", b.timezone
        FROM "Appointment" a LEFT JOIN "Branch" b ON b."organisationId" = a."organisationId" AND b.id = a."branchId"
        WHERE a."organisationId" = ${organisationId}::uuid AND a."customerId" = ANY(${customers.map((c) => c.id)}::uuid[])
          AND a.status IN ('SCHEDULED', 'CONFIRMED') AND a."startsAt" > now()
        ORDER BY a."customerId", a."startsAt" ASC`;
      for (const r of rows) out.set(r.customerId, { ...out.get(r.customerId), appointment_date: formatAppointment(r.startsAt, r.timezone || tz) });
    }
    return out;
  }

  /** Refuses a template that cannot be sent: a draft, a copy-only channel, or something Company knowledge lacks. */
  private assertSendable(template: { channel: TemplateChannelName; status: string; subject: string | null; body: string; productId: string | null }, business: Business): asserts template is typeof template & { channel: SendableChannel } {
    if (template.status !== "PUBLISHED") throw new BadRequestException({ code: "TEMPLATE_NOT_PUBLISHED", message: "Publish this template before sending it" });
    if (!isSendable(template.channel)) throw new BadRequestException({ code: "TEMPLATE_NOT_SENDABLE", message: "LinkedIn messages and call scripts are copied, not sent by ZyvaConnect" });
    const missing = this.knowledgeMissing(template, business);
    if (missing.length) throw new BadRequestException({ code: "KNOWLEDGE_MISSING", message: `This template uses ${missing.join(" and ")}: add ${missing.length > 1 ? "them" : "it"} in Company knowledge and publish it first` });
  }

  /** What the template needs from published Company knowledge that is not there. */
  private knowledgeMissing(template: { subject: string | null; body: string; productId: string | null }, business: Business) {
    const missing: string[] = missingKnowledge(business.vars, template.body, template.subject);
    if (placeholdersIn(template.body, template.subject).includes("product_name") && !(template.productId && business.productNames.has(template.productId))) missing.push("its product");
    return missing;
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
      this.business(ctx.organisationId),
    ]);
    if (!template) throw new NotFoundException("Template not found");
    if (!customer) throw new NotFoundException("Customer not found");
    this.assertSendable(template, org);
    const needs = customerNeeds(template.body, template.subject);
    const personVars = (await this.customerVars(ctx.organisationId, [customer], needs)).get(customer.id) ?? {};
    const consent = (await this.latestConsent(ctx.organisationId, template.channel, [customer.id])).get(customer.id);
    const eligible = this.eligibility(customer, template.channel, template.purpose, consent);
    const lacking = customerMissing(needs, personVars);
    const check: Eligibility = eligible.eligible && lacking ? { eligible: false, reason: lacking } : eligible;
    const base = { organisationId: ctx.organisationId, customerId: customer.id, templateId: template.id, channel: template.channel, purpose: template.purpose, body: this.bodyText(template, this.vars(customer, org, template, personVars)), sentByUserId: ctx.userId };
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
      this.business(organisationId),
      this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId, channel: message.channel } } }),
    ]);
    const consent = customer ? (await this.latestConsent(organisationId, message.channel, [customer.id])).get(customer.id) : undefined;
    if (!message.template && message.conversationId) { await this.sendInboxReply(message, customer, consent, config); return; }
    const needs = message.template ? customerNeeds(message.template.body, message.template.subject) : null;
    let personVars = customer && needs ? (await this.customerVars(organisationId, [customer], needs)).get(customer.id) : undefined;
    // A feedback request's link carries a one-time token, sealed on the request until this send.
    const feedback = needs?.feedback ? await this.db.client.feedbackRequest.findFirst({ where: { organisationId, messageId }, select: { id: true, tokenEnc: true } }) : null;
    if (feedback?.tokenEnc) personVars = { ...personVars, feedback_link: feedbackLink(feedback.id, decryptSecret("feedback-token", feedback.tokenEnc)) };
    try { await this.sendMessage(message, message.template, customer, org, consent, config, personVars); }
    finally { if (feedback) await this.db.client.feedbackRequest.updateMany({ where: { id: feedback.id }, data: { tokenEnc: null } }); }
  }

  /**
   * Feedback sweep: queues the email for one due request, or says why it was skipped. The link token is
   * made here; only its hash stays once the email has gone. Returns the request's new status.
   */
  async queueFeedback(organisationId: string, requestId: string, templateId: string): Promise<{ status: "SENT" } | { status: "SKIPPED"; reason: string }> {
    const request = await this.db.client.feedbackRequest.findFirst({ where: { organisationId, id: requestId, status: "SCHEDULED" } });
    if (!request) return { status: "SKIPPED", reason: "Already handled" };
    const [template, customer, biz] = await Promise.all([
      this.db.client.messageTemplate.findFirst({ where: { organisationId, id: templateId, archivedAt: null } }),
      this.db.client.customer.findFirst({ where: { organisationId, id: request.customerId, deletedAt: null }, select: RECIPIENT }),
      this.business(organisationId),
    ]);
    if (!template || template.status !== "PUBLISHED" || template.channel !== "EMAIL" || !customerNeeds(template.body, template.subject).feedback) return { status: "SKIPPED", reason: "The feedback email template is missing, unpublished or has no {{feedback_link}}" };
    if (!customer) return { status: "SKIPPED", reason: "Customer was deleted" };
    const consent = (await this.latestConsent(organisationId, "EMAIL", [customer.id])).get(customer.id);
    const check = this.eligibility(customer, "EMAIL", template.purpose, consent);
    if (!check.eligible) return { status: "SKIPPED", reason: check.reason };
    const config = await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId, channel: "EMAIL" } } });
    if (!config?.active) return { status: "SKIPPED", reason: this.notSetUp("EMAIL") };
    const token = randomBytes(32).toString("base64url");
    const vars = this.vars(customer, biz, template, { feedback_link: FEEDBACK_LINK_STORED });
    await this.db.client.$transaction(async (tx) => {
      const message = await tx.message.create({ data: { organisationId, customerId: customer.id, templateId: template.id, channel: "EMAIL", purpose: template.purpose, toAddress: check.to, body: this.bodyText(template, vars), sentByUserId: null } });
      const claimed = await tx.feedbackRequest.updateMany({ where: { id: requestId, status: "SCHEDULED" }, data: {
        status: "SENT", sentAt: new Date(), messageId: message.id, tokenHash: createHash("sha256").update(token).digest("hex"), tokenEnc: encryptSecret("feedback-token", token), expiresAt: new Date(Date.now() + FEEDBACK_LINK_DAYS * 86_400_000),
      } });
      if (!claimed.count) throw new FeedbackRace();
      await enqueue(tx, [{ type: "message.send", organisationId, payload: { messageId: message.id } }]);
    }).catch((e) => { if (!(e instanceof FeedbackRace)) throw e; });
    return { status: "SENT" };
  }

  /**
   * Sends one QUEUED message: the consent gate at send time, then a claim (sendStartedAt), then the
   * provider. A message already claimed when it arrives here was interrupted mid-send: it is marked
   * FAILED, not sent again, because the provider may already have delivered it and a duplicate text to
   * a patient is worse than a missing one. Returns the final status, or null if another run claimed it.
   */
  private async sendMessage(
    message: { id: string; organisationId?: string; customerId: string; campaignId?: string | null; channel: ConsentChannel; purpose: MessagePurpose; sendStartedAt: Date | null },
    template: Template | null, customer: Recipient | null, biz: Business, consent: string | undefined, config: ChannelConfig | null, personVars: CustomerVars = {},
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
    const lacking = customerMissing(customerNeeds(template.body, template.subject), personVars);
    if (lacking) return finish({ status: "BLOCKED", blockedReason: lacking });
    if (!config?.active) return finish({ status: "FAILED", error: this.notSetUp(message.channel) });
    const missing = this.knowledgeMissing(template, biz);
    if (missing.length) return finish({ status: "FAILED", error: `The template uses ${missing.join(" and ")}, which published Company knowledge no longer has` });
    const vars = this.vars(customer, biz, template, personVars);
    const { text, params } = render(template.body, vars);
    const rich = message.channel === "EMAIL" && template.richText;
    const plain = rich ? emailText(text) : text;
    // The stored copy never holds a live feedback link.
    const stored = personVars.feedback_link ? (rich ? emailText : (t: string) => t)(render(template.body, { ...vars, feedback_link: FEEDBACK_LINK_STORED }).text) : plain;
    const claimed = await this.db.client.message.updateMany({ where: { id: message.id, status: "QUEUED", sendStartedAt: null }, data: { sendStartedAt: new Date(), toAddress: check.to, body: stored } });
    if (!claimed.count) return null;
    const req: SendRequest = { to: check.to, subject: template.subject ? render(template.subject, vars).text : null, body: plain, ...(rich ? { html: emailHtml(text) } : {}), providerTemplate: template.providerTemplate, language: template.language, params };
    try {
      const creds = config.credentialsEnc ? JSON.parse(decryptSecret("channel-credentials", config.credentialsEnc)) : {};
      const result = message.channel === "EMAIL" ? await this.providers.email(config.sender, req)
        : message.channel === "SMS" ? await this.providers.sms(config.sender, creds, req)
        : await this.providers.whatsapp(config.sender, creds, req);
      const sent = await finish({ status: "SENT", providerMessageId: result.providerMessageId || null });
      // A personal message is contact; a campaign sent to many people is not (the campaign path passes
      // neither field, and a single send passes campaignId: null).
      if (message.organisationId && message.campaignId === null) await markFirstContact(this.db.client, message.organisationId, { customerId: message.customerId }).catch((e: Error) => this.log.warn({ msg: "first contact not recorded", messageId: message.id, error: e.message }));
      return sent;
    } catch (e) {
      const error = e instanceof ProviderError ? e.message : "Sending failed";
      if (!(e instanceof ProviderError)) this.log.warn({ msg: "send failed", messageId: message.id, error: (e as Error).message });
      return finish({ status: "FAILED", error: error.slice(0, 500) });
    }
  }

  /**
   * Sends one queued Inbox reply (free text, WhatsApp): consent and the 24-hour window are checked
   * again at send time, then the same claim as other sends, so it goes out at most once.
   */
  private async sendInboxReply(
    message: { id: string; organisationId: string; customerId: string; conversationId: string | null; channel: ConsentChannel; purpose: MessagePurpose; body: string; sendStartedAt: Date | null },
    customer: Recipient | null, consent: string | undefined, config: ChannelConfig | null,
  ): Promise<MessageStatus | null> {
    const finish = async (data: { status: MessageStatus; error?: string; blockedReason?: string; providerMessageId?: string | null }) => {
      await this.db.client.message.updateMany({ where: { id: message.id, status: "QUEUED" }, data });
      return data.status;
    };
    if (message.sendStartedAt) return finish({ status: "FAILED", error: "Sending was interrupted by a restart and was not repeated, to avoid a duplicate message. Check with the customer if needed." });
    if (message.channel !== "WHATSAPP") return finish({ status: "FAILED", error: "Inbox replies are available on WhatsApp only" });
    if (!customer) return finish({ status: "BLOCKED", blockedReason: "Customer was deleted" });
    const check = this.eligibility(customer, message.channel, message.purpose, consent);
    if (!check.eligible) return finish({ status: "BLOCKED", blockedReason: check.reason });
    if (!config?.active) return finish({ status: "FAILED", error: this.notSetUp(message.channel) });
    const conversation = await this.db.client.conversation.findFirst({ where: { organisationId: message.organisationId, id: message.conversationId ?? undefined }, select: { lastInboundAt: true } });
    if (!conversation?.lastInboundAt || Date.now() - conversation.lastInboundAt.getTime() > WHATSAPP_WINDOW_MS) return finish({ status: "FAILED", error: "WhatsApp's 24-hour reply window closed before this was sent. Send an approved template instead." });
    const claimed = await this.db.client.message.updateMany({ where: { id: message.id, status: "QUEUED", sendStartedAt: null }, data: { sendStartedAt: new Date(), toAddress: check.to } });
    if (!claimed.count) return null;
    try {
      if (!this.providers.whatsappText) throw new ProviderError("WhatsApp replies aren't available");
      const creds = config.credentialsEnc ? JSON.parse(decryptSecret("channel-credentials", config.credentialsEnc)) : {};
      const result = await this.providers.whatsappText(config.sender, creds, { to: check.to, body: message.body });
      const sent = await finish({ status: "SENT", providerMessageId: result.providerMessageId || null });
      await markFirstContact(this.db.client, message.organisationId, { customerId: message.customerId }).catch((e: Error) => this.log.warn({ msg: "first contact not recorded", messageId: message.id, error: e.message }));
      return sent;
    } catch (e) {
      const error = e instanceof ProviderError ? e.message : "Sending failed";
      if (!(e instanceof ProviderError)) this.log.warn({ msg: "reply failed", messageId: message.id, error: (e as Error).message });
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
    this.assertSendable(template, await this.business(organisationId));
    const needs = customerNeeds(template.body, template.subject);
    const reasons = new Map<string, number>(); let eligible = 0, matched = 0;
    for await (const customers of this.audiencePages(organisationId, data.audience)) {
      matched += customers.length;
      const [consent, personVars] = await Promise.all([this.latestConsent(organisationId, template.channel, customers.map((c) => c.id)), this.customerVars(organisationId, customers, needs)]);
      for (const c of customers) {
        const e = this.eligibility(c, template.channel, template.purpose, consent.get(c.id));
        const reason = e.eligible ? customerMissing(needs, personVars.get(c.id) ?? {}) : e.reason;
        if (!reason) eligible++; else reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      }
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
    this.assertSendable(template, await this.business(ctx.organisationId));
    const config = await this.db.client.channelConfig.findUnique({ where: { organisationId_channel: { organisationId: ctx.organisationId, channel: template.channel } } });
    if (!config?.active) throw new BadRequestException(`${template.channel.toLowerCase()} sending is not set up. Configure it in Settings → Messaging first.`);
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
      const org = await this.business(organisationId);
      const needs = customerNeeds(campaign.template.body, campaign.template.subject);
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
        const personVars = await this.customerVars(organisationId, customers, needs);
        let progressed = 0;
        for (const m of batch) {
          if (job.signal.aborted) break;
          const status = await this.sendMessage(m, campaign.template, byId.get(m.customerId) ?? null, org, consent.get(m.customerId), config, personVars.get(m.customerId));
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
  private async fixRecipients(campaign: { id: string; organisationId: string; channel: ConsentChannel; audience: Prisma.JsonValue; createdByUserId: string | null; template: Template }, biz: Business) {
    const audience = this.Audience.safeParse(campaign.audience ?? {});
    const { organisationId, template } = campaign;
    for await (const customers of this.audiencePages(organisationId, audience.success ? audience.data : {})) {
      await this.db.client.message.createMany({ skipDuplicates: true, data: customers.map((c) => ({
        organisationId, customerId: c.id, campaignId: campaign.id, templateId: template.id, channel: campaign.channel, purpose: template.purpose,
        toAddress: (campaign.channel === "EMAIL" ? c.email : c.phoneNormalized) ?? "-", body: this.bodyText(template, this.vars(c, biz, template)), sentByUserId: campaign.createdByUserId,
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
        const phone = normalizePhone(m.from);
        if (!phone) continue;
        const stop = STOP_WORDS.test(m.text?.body ?? "");
        const name = value.contacts.find((c) => c.wa_id === m.from)?.profile?.name;
        const done = await this.applyOnce(`message:${m.id}`, async (tx) => {
          await this.storeInbound(tx, value.metadata.phone_number_id, phone, m, name);
          if (!stop) return;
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

  /**
   * Keeps a customer's WhatsApp message in the Inbox of the one workspace that verified this number
   * (none: the message is not kept). An unknown phone number becomes a new prospect customer.
   * Runs in the webhook's system transaction.
   */
  private async storeInbound(tx: Prisma.TransactionClient, phoneNumberId: string, phone: string, m: InboundWhatsApp, profileName: string | undefined) {
    const owner = await tx.channelConfig.findFirst({ where: { channel: "WHATSAPP", sender: phoneNumberId, active: true, verifiedAt: { not: null } }, select: { organisationId: true } });
    if (!owner) return;
    const { organisationId } = owner;
    // Meta's timestamp has whole seconds only: the window runs from it, but the thread is ordered by
    // when the message arrived, unless Meta delivered it late (a retry), when its own time is used.
    const at = new Date(Number(m.timestamp) * 1000 || Date.now());
    const received = Date.now() - at.getTime() > 60_000 ? at : new Date();
    let customer = await tx.customer.findFirst({ where: { organisationId, phoneNormalized: phone, deletedAt: null, mergedIntoId: null }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!customer) {
      const fullName = (profileName?.trim() || `+${phone}`).slice(0, 180);
      customer = await tx.customer.create({ data: { organisationId, fullName, phone: `+${phone}`, phoneNormalized: phone, source: "WhatsApp", status: "PROSPECT" }, select: { id: true } });
      await this.audit.record({ organisationId, userId: null }, { action: "customer.created", objectType: "Customer", objectId: customer.id, metadata: { via: "WhatsApp message" } }, tx);
    }
    const conversation = await tx.conversation.upsert({
      where: { organisationId_customerId_channel: { organisationId, customerId: customer.id, channel: "WHATSAPP" } },
      create: { organisationId, customerId: customer.id, channel: "WHATSAPP", unreadCount: 1, lastMessageAt: received, lastInboundAt: at },
      update: { status: "OPEN", resolvedAt: null, unreadCount: { increment: 1 }, lastMessageAt: received, lastInboundAt: at },
      select: { id: true },
    });
    await tx.message.create({ data: {
      organisationId, customerId: customer.id, conversationId: conversation.id, channel: "WHATSAPP", purpose: "SERVICE", direction: "INBOUND", status: "RECEIVED",
      toAddress: `+${phone}`, body: inboundText(m), providerMessageId: m.id, createdAt: received,
    } });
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
type InboundWhatsApp = z.infer<typeof WhatsAppPayload>["entry"][number]["changes"][number]["value"]["messages"][number];
/** The text kept for an inbound message: its text, or a label for other kinds, with any caption. */
function inboundText(m: InboundWhatsApp): string {
  if (m.text?.body) return m.text.body;
  const reply = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? m.button?.text;
  if (reply) return reply;
  const kind = m.type ?? "message";
  const caption = m.image?.caption ?? m.video?.caption ?? m.document?.caption ?? m.document?.filename;
  return caption ? `[${kind}] ${caption}` : `[${kind}]`;
}
const WhatsAppPayload = z.object({
  entry: z.array(z.object({
    changes: z.array(z.object({
      value: z.object({
        metadata: z.object({ phone_number_id: z.string().min(1).max(64) }),
        statuses: z.array(z.object({ id: z.string().min(1).max(200), status: z.string().max(40) })).max(1000).default([]),
        messages: z.array(z.object({
          id: z.string().min(1).max(200), from: z.string().min(5).max(32), timestamp: z.string().max(20).optional(), type: z.string().max(40).optional(),
          text: z.object({ body: z.string().max(4096) }).optional(),
          // Media and other kinds: only a caption or label is kept (no media download yet).
          image: z.object({ caption: z.string().max(1024).optional() }).optional(), video: z.object({ caption: z.string().max(1024).optional() }).optional(),
          document: z.object({ caption: z.string().max(1024).optional(), filename: z.string().max(240).optional() }).optional(),
          button: z.object({ text: z.string().max(256).optional() }).optional(),
          interactive: z.object({ button_reply: z.object({ title: z.string().max(256) }).optional(), list_reply: z.object({ title: z.string().max(256) }).optional() }).optional(),
        })).max(1000).default([]),
        contacts: z.array(z.object({ wa_id: z.string().max(32), profile: z.object({ name: z.string().max(256) }).optional() })).max(1000).default([]),
      }),
    })).max(100).default([]),
  })).max(100),
});
