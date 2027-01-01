import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { cancelFeedback, scheduleFeedback } from "../feedback/feedback.js";
import { runAsSystem, setDbContext, type LeadStatus, type Prisma, type StageOutcome } from "@zyva/database";
import { organisationFeatures } from "../core/features.js";
import { assertWithinLimit } from "../core/limits.js";
import { resolveCustomFields } from "../core/custom-fields.js";
import { AutomationService } from "../automation/automation.service.js";
import { AuditService, changedFields } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { parse } from "../core/validation.js";
import { WebhooksService } from "../core/webhooks.service.js";

const CustomerInput = z.object({
  fullName: z.string().trim().min(1).max(180),
  phone: z.string().trim().max(32).optional().nullable(),
  email: z.email().trim().max(320).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  companyName: z.string().trim().max(200).optional().nullable().transform((v) => (v === "" ? null : v)),
  source: z.string().trim().max(80).optional().nullable(),
  preferredChannel: z.enum(["WHATSAPP", "EMAIL", "SMS", "PHONE"]).optional().nullable(),
  branchId: z.uuid().optional().nullable(),
  assignedUserId: z.uuid().optional().nullable(),
  status: z.enum(["PROSPECT", "ACTIVE", "INACTIVE"]).optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
});
const LeadInput = z.object({
  customerId: z.uuid(), branchId: z.uuid().optional().nullable(), stageId: z.uuid(),
  assignedUserId: z.uuid().optional().nullable(), teamCategoryId: z.uuid().optional().nullable(), source: z.string().trim().min(1).max(80),
  priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).default("NORMAL"), followUpAt: z.coerce.date().optional().nullable(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  enquiryMessage: z.string().trim().max(2000).optional(), productId: z.uuid().optional().nullable(),
});
/** One-step enquiry capture (walk-in, phone call…): finds or creates the customer, then opens a lead. */
const QuickLeadInput = z.object({
  fullName: z.string().trim().min(1).max(180),
  phone: z.string().trim().max(32).optional(),
  email: z.email().trim().max(320).optional(),
  city: z.string().trim().max(100).optional(),
  companyName: z.string().trim().max(200).optional(),
  source: z.string().trim().min(1).max(80),
  pipelineId: z.uuid().optional(),
  branchId: z.uuid().optional().nullable(),
  assignedUserId: z.uuid().optional().nullable(),
  teamCategoryId: z.uuid().optional().nullable(),
  priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).default("NORMAL"),
  customFields: z.record(z.string(), z.unknown()).optional(),
  enquiryMessage: z.string().trim().max(2000).optional(), productId: z.uuid().optional().nullable(),
}).refine((v) => Boolean(v.phone || v.email), { message: "Add a phone number or email address" });
/** Why a lead was lost, as a fixed list (Lead.lostReasonCode). */
export const LOST_REASONS = ["PRICE", "TIMING", "COMPETITOR", "NO_RESPONSE", "NOT_A_FIT", "NO_LONGER_NEEDED", "SPAM_OR_DUPLICATE", "OTHER"] as const;
/** Campaign tags a tracked link may carry; kept in Lead.sourceDetail. No personal data. */
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;
const TaskInput = z.object({
  title: z.string().trim().min(1).max(180), dueAt: z.coerce.date(),
  customerId: z.uuid().optional().nullable(), leadId: z.uuid().optional().nullable(),
  branchId: z.uuid().optional().nullable(), assignedUserId: z.uuid().optional().nullable(),
});

// Stable newest-first ordering: createdAt alone is not unique, so equal timestamps
// could be skipped or repeated across cursor pages without the id tie-breaker.
const NEWEST_FIRST = [{ createdAt: "desc" }, { id: "desc" }] as const;

function requireUuid(value: string) {
  if (!z.uuid().safeParse(value).success) throw new NotFoundException();
  return value;
}

/**
 * Canonical phone key for duplicate matching, defaulting to India (+91).
 * "+91 98765 43210", "098765 43210", "0091-9876543210" and "9876543210" all map to "919876543210".
 */
/**
 * Serializes work on one contact (phone and/or email) within an organisation, so two simultaneous
 * requests cannot both miss the duplicate check and create two customers. Used by every path that
 * creates customers: website capture, quick lead and the customer form. Keys are sorted, so
 * transactions always lock in the same order (no deadlocks). Released when the transaction ends.
 *
 * There is deliberately no unique index on phone or email: merged customers keep their contact
 * details (soft-deleted, linked by mergedIntoId), and imports may hold legitimate duplicates to merge.
 */
const SETTINGS_FIELDS = { id: true, name: true, timezone: true, industry: true, gstin: true, publicLeadKey: true, privacyNoticeUrl: true, privacyNoticeVersion: true } as const;
/** Shown on the public form; the version is stored with each consent, so the wording given can be proved later. Change the version whenever the text changes. */
export const CAPTURE_CONSENT_VERSION = "capture-consent-v1";
/** Tracked enquiry-form links (?source=key) and the lead source each one records. */
export const TRACKED_SOURCES: Record<string, string> = {
  "google-business-profile": "Google Business Profile",
  "chatgpt-ads": "ChatGPT Ads",
  "google-ads": "Google Ads",
  "meta-ads": "Meta Ads",
};
export const CAPTURE_PURPOSE = (organisation: string) => `${organisation} uses these details only to reply to your enquiry and arrange your visit.`;
export const CAPTURE_CONSENT_TEXT = (organisation: string) => `I would also like to receive offers and reminders from ${organisation} by WhatsApp, SMS or email at the details above. I can stop at any time by replying STOP.`;

export async function lockContact(tx: Prisma.TransactionClient, organisationId: string, phoneNormalized: string | null, email: string | null) {
  const keys = [phoneNormalized && `phone:${phoneNormalized}`, email && `email:${email}`]
    .filter((key): key is string => Boolean(key)).map((key) => `${organisationId}:${key}`).sort();
  for (const key of keys) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export function normalizePhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10 && /^[6-9]/.test(digits)) digits = `91${digits}`;
  return digits || null;
}

/** The lead status implied by a stage; a stage is the single source of truth for status. */
export function statusForStage(stage: { outcome: StageOutcome }): LeadStatus {
  return stage.outcome === "WON" ? "CONVERTED" : stage.outcome === "LOST" ? "LOST" : "OPEN";
}

type Page<T extends { id: string }> = { data: T[]; nextCursor: string | null };
function toPage<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const data = rows.slice(0, limit);
  return { data, nextCursor: rows.length > limit ? data.at(-1)?.id ?? null : null };
}

const isTimeZone = (tz: string) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };
const branchNameTaken = (e: unknown): never => {
  if ((e as { code?: string })?.code === "P2002") throw new ConflictException({ code: "BRANCH_NAME_TAKEN", message: "A branch with this name already exists" });
  throw e;
};

@Injectable()
export class CrmService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly automation: AutomationService, private readonly webhooks: WebhooksService) {}

  async listMembers(organisationId: string) {
    const memberships = await this.db.client.membership.findMany({
      where: { organisationId, status: "ACTIVE" }, orderBy: { createdAt: "asc" },
      include: { user: { select: { id: true, fullName: true, email: true, emailVerifiedAt: true, createdAt: true } } },
    });
    return memberships.map(({ id, role, createdAt, user }) => ({ id, role, joinedAt: createdAt, user }));
  }

  async getOrganisationSettings(organisationId: string) {
    const organisation = await this.db.client.organisation.findFirst({
      where: { id: organisationId, status: "ACTIVE" },
      select: SETTINGS_FIELDS,
    });
    if (!organisation) throw new NotFoundException();
    return organisation;
  }

  /** What the public enquiry form shows before anything is submitted: who receives it, why, and the privacy notice. */
  async captureFormInfo(publicKey: string) {
    if (!z.uuid().safeParse(publicKey).success) throw new NotFoundException();
    // System context: the public key is what identifies the organisation.
    const organisation = await runAsSystem(() => this.db.client.organisation.findFirst({
      where: { publicLeadKey: publicKey, status: "ACTIVE", deletedAt: null },
      select: { id: true, name: true, privacyNoticeUrl: true, privacyNoticeVersion: true, featureOverrides: true },
    }));
    if (!organisation) throw new NotFoundException();
    // A form that is switched off looks like one that does not exist.
    if (!(await organisationFeatures(organisation.id, organisation.featureOverrides)).leadCapture) throw new NotFoundException();
    const { featureOverrides: _features, id: _id, ...details } = organisation;
    const logo = await runAsSystem(() => this.db.client.organisationLogo.findUnique({ where: { organisationId: organisation.id }, select: { version: true } }));
    return { ...details, logoVersion: logo?.version ?? null, purpose: CAPTURE_PURPOSE(organisation.name), consentText: CAPTURE_CONSENT_TEXT(organisation.name), consentTextVersion: CAPTURE_CONSENT_VERSION };
  }

  /** Caller needs the route's permission (see @RequirePermission), enforced by TenantGuard. */
  async updateOrganisationSettings(ctx: Ctx, input: unknown) {
    const data = parse(z.object({
      name: z.string().trim().min(2).max(180).optional(),
      timezone: z.string().trim().min(1).max(64).optional(),
      industry: z.string().trim().max(80).nullable().optional(),
      gstin: z.string().trim().max(15).nullable().optional(),
      privacyNoticeUrl: z.url({ protocol: /^https$/, error: "Enter the full https:// link to your privacy notice" }).trim().max(500).nullable().optional(),
      privacyNoticeVersion: z.string().trim().min(1).max(40).nullable().optional(),
    }), input);
    return this.db.client.$transaction(async (tx) => {
      const updated = await tx.organisation.update({ where: { id: ctx.organisationId }, data,
        select: SETTINGS_FIELDS,
      });
      await this.audit.record(ctx, { action: "organisation.settings_updated", objectType: "Organisation", objectId: ctx.organisationId, metadata: { fields: changedFields(data) } }, tx);
      return updated;
    });
  }

  async captureWebsiteLead(publicKey: string, input: unknown) {
    const schema = z.object({
      fullName: z.string().trim().min(1).max(180), phone: z.string().trim().max(32).optional(),
      email: z.email().trim().max(320).optional(), city: z.string().trim().max(100).optional(),
      website: z.string().max(200).optional(),
      // Optional, unticked by default on the form: permission to send messages, recorded as consent evidence.
      contactConsent: z.boolean().optional(),
      // Which tracked link the person came from (e.g. ?source=chatgpt-ads). Only known keys count.
      source: z.string().max(40).optional(),
      message: z.string().trim().max(2000).optional(),
      utm: z.record(z.string(), z.string().max(200)).optional(),
    }).refine((value) => Boolean(value.phone || value.email), { message: "Add a phone number or email address" });
    const { message, utm, ...data } = parse(schema, input);
    if (data.website) return { accepted: true };
    const source = (data.source && TRACKED_SOURCES[data.source]) || "Website";
    if (!z.uuid().safeParse(publicKey).success) throw new NotFoundException();
    // System context: the public key is what identifies the organisation.
    const organisation = await runAsSystem(() => this.db.client.organisation.findFirst({
      where: { publicLeadKey: publicKey, status: "ACTIVE", deletedAt: null }, select: { id: true, name: true, privacyNoticeUrl: true, privacyNoticeVersion: true, featureOverrides: true },
    }));
    if (!organisation || !(await organisationFeatures(organisation.id, organisation.featureOverrides)).leadCapture) throw new NotFoundException();
    const tags = Object.fromEntries(UTM_KEYS.flatMap((k) => (utm?.[k]?.trim() ? [[k.slice(4), utm[k].trim().slice(0, 100)]] : [])));
    return this.receiveLead(organisation, { ...data, source, via: "website form", enquiryMessage: message || undefined, ...(Object.keys(tags).length ? { sourceDetail: { platform: "form", utm: tags } } : {}) });
  }

  /**
   * A lead from outside the workspace (the enquiry form, an ad platform): matches or creates the
   * customer, creates the lead in the default pipeline, runs automation and records consent when given.
   * `onCreated` runs in the same transaction, e.g. to record an ad platform's lead ID exactly once.
   */
  async receiveLead(
    organisation: { id: string; privacyNoticeUrl: string | null; privacyNoticeVersion: string | null },
    data: { fullName: string; phone?: string; email?: string; city?: string; contactConsent?: boolean; source: string; via: string; sourceDetail?: Prisma.InputJsonObject; enquiryMessage?: string },
    onCreated?: (tx: Prisma.TransactionClient, leadId: string) => Promise<void>,
  ) {
    const { source } = data;
    const organisationId = organisation.id;
    /** Consent for each channel the person gave details for, with what they were shown. */
    const recordConsent = async (tx: Prisma.TransactionClient, customerId: string, leadId: string | null) => {
      if (!data.contactConsent) return;
      const channels = [...(email ? ["EMAIL" as const] : []), ...(phoneNormalized ? ["WHATSAPP" as const, "SMS" as const] : [])];
      const evidenceRef = [`form=${CAPTURE_CONSENT_VERSION}`, leadId && `lead=${leadId}`, organisation.privacyNoticeUrl && `notice=${organisation.privacyNoticeUrl}`].filter(Boolean).join(";").slice(0, 500);
      await tx.consentRecord.createMany({ data: channels.map((channel) => ({
        organisationId, customerId, channel, purpose: "Marketing messages", action: "GRANTED" as const, source: source === "Website" ? "Website enquiry form" : `Enquiry form (${source})`,
        evidenceRef, policyVersion: organisation.privacyNoticeVersion ?? "no-notice", occurredAt: now,
      })) });
      await this.audit.record({ organisationId, userId: null }, { action: "consent.granted", objectType: "Customer", objectId: customerId, metadata: { channels, via: data.via } }, tx);
    };
    setDbContext({ organisationId });
    const phone = data.phone ?? null;
    const phoneNormalized = normalizePhone(phone);
    const email = data.email?.toLowerCase() ?? null;
    const now = new Date();
    const result = await this.db.client.$transaction(async (tx) => {
      await lockContact(tx, organisationId, phoneNormalized, email);
      const customer = await tx.customer.findFirst({ where: {
        organisationId, deletedAt: null,
        OR: [
          ...(phoneNormalized ? [{ phoneNormalized }] : []),
          ...(email ? [{ emailNormalized: email }] : []),
        ],
      } });
      if (customer) {
        const recent = await tx.lead.findFirst({
          where: { organisationId, customerId: customer.id, source, createdAt: { gte: new Date(now.getTime() - 2 * 60 * 1000) } },
          select: { id: true },
        });
        if (recent) { await recordConsent(tx, customer.id, recent.id); if (onCreated) await onCreated(tx, recent.id); return { accepted: true }; }
      }
      const [stage, branch, owner] = await Promise.all([
        tx.leadStage.findFirst({ where: { organisationId, outcome: "OPEN", pipeline: { isDefault: true } }, orderBy: { position: "asc" } }),
        tx.branch.findFirst({ where: { organisationId, active: true }, orderBy: { createdAt: "asc" } }),
        tx.membership.findFirst({ where: { organisationId, role: "OWNER", status: "ACTIVE" }, select: { userId: true } }),
      ]);
      if (!stage) throw new BadRequestException("This organisation has no active lead stage");
      if (!customer) await assertWithinLimit(tx, organisationId, "customers");
      const contact = customer ?? await tx.customer.create({ data: {
        organisationId, branchId: branch?.id, assignedUserId: owner?.userId,
        fullName: data.fullName, phone, phoneNormalized, email, emailNormalized: email,
        city: data.city ?? null, source, status: "PROSPECT",
      } });
      const lead = await tx.lead.create({ data: {
        organisationId, branchId: branch?.id, customerId: contact.id, stageId: stage.id,
        source, ...(data.sourceDetail ? { sourceDetail: data.sourceDetail } : {}), ...(data.enquiryMessage ? { enquiryMessage: data.enquiryMessage.slice(0, 2000) } : {}), priority: "NORMAL", status: "OPEN",
      } });
      await tx.leadEvent.create({ data: { organisationId, leadId: lead.id, eventType: "CREATED", toValue: stage.id } });
      await recordConsent(tx, contact.id, lead.id);
      // The source appears in lead-source pickers and spend reports from the first lead on.
      if (source !== "Website") await tx.leadSource.createMany({ data: [{ organisationId, name: source, position: 100 }], skipDuplicates: true });
      if (onCreated) await onCreated(tx, lead.id);
      // Automation rules (e.g. round-robin) get the first chance to assign; otherwise the owner gets it.
      const after = await this.automation.run(tx, { organisationId, userId: null }, "LEAD_CREATED", { ...lead, pipelineId: stage.pipelineId });
      if (!after.assignedUserId && owner) await tx.lead.update({ where: { id: lead.id }, data: { assignedUserId: owner.userId } });
      await this.audit.record({ organisationId, userId: null }, { action: "lead.captured", objectType: "Lead", objectId: lead.id, metadata: { source, via: data.via, newCustomer: !customer } }, tx);
      await this.emitLeadCreated(tx, organisationId, { ...lead, assignedUserId: after.assignedUserId ?? owner?.userId ?? null }, contact, !customer);
      return { accepted: true };
    });
    return result;
  }

  /** Webhook payloads: identifiers and contact fields only; written in the transaction that creates the lead. */
  private async emitLeadCreated(tx: Prisma.TransactionClient, organisationId: string, lead: { id: string; customerId: string; source: string; status: string; stageId: string; priority: string; assignedUserId: string | null; createdAt: Date }, customer: { id: string; fullName: string; phone: string | null; email: string | null; city: string | null; source: string | null }, newCustomer: boolean) {
    const c = { id: customer.id, fullName: customer.fullName, phone: customer.phone, email: customer.email, city: customer.city, source: customer.source };
    if (newCustomer) await this.webhooks.emit(tx, organisationId, "customer.created", { customer: c });
    await this.webhooks.emit(tx, organisationId, "lead.created", { lead: { id: lead.id, customerId: lead.customerId, source: lead.source, status: lead.status, stageId: lead.stageId, priority: lead.priority, assignedUserId: lead.assignedUserId, createdAt: lead.createdAt }, customer: c });
  }

  /** Stages of one pipeline (default pipeline if none given), in order. */
  async listStages(organisationId: string, pipelineId?: string) {
    if (pipelineId !== undefined && !z.uuid().safeParse(pipelineId).success) throw new BadRequestException("Invalid pipeline");
    return this.db.client.leadStage.findMany({
      where: { organisationId, pipeline: pipelineId ? { id: pipelineId } : { isDefault: true } },
      orderBy: { position: "asc" },
    });
  }

  listBranches(organisationId: string) {
    return this.db.client.branch.findMany({ where: { organisationId, active: true }, orderBy: { name: "asc" } });
  }

  /** Caller needs the route's permission (see @RequirePermission), enforced by TenantGuard. */
  async createBranch(ctx: Ctx, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(120), city: z.string().trim().max(100).optional(), timezone: z.string().trim().max(64).optional() }), input);
    return this.db.client.$transaction(async (tx) => {
      const branch = await tx.branch.create({ data: { organisationId: ctx.organisationId, ...data } });
      await this.audit.record(ctx, { action: "branch.created", objectType: "Branch", objectId: branch.id }, tx);
      return branch;
    }).catch(branchNameTaken);
  }

  /** Every branch, active or not, with what's in it. For managers (settings.manage). */
  async branchOverview(organisationId: string) {
    const db = this.db.client;
    const weekAhead = new Date(Date.now() + 7 * 24 * 3600_000);
    const [branches, leads, customers, members, appointments] = await Promise.all([
      db.branch.findMany({ where: { organisationId }, orderBy: [{ active: "desc" }, { name: "asc" }] }),
      db.lead.groupBy({ by: ["branchId"], where: { organisationId, deletedAt: null, status: "OPEN", branchId: { not: null } }, _count: { _all: true } }),
      db.customer.groupBy({ by: ["branchId"], where: { organisationId, deletedAt: null, mergedIntoId: null, branchId: { not: null } }, _count: { _all: true } }),
      db.membership.groupBy({ by: ["branchId"], where: { organisationId, status: "ACTIVE", branchId: { not: null } }, _count: { _all: true } }),
      db.appointment.groupBy({ by: ["branchId"], where: { organisationId, status: "SCHEDULED", startsAt: { gte: new Date(), lt: weekAhead }, branchId: { not: null } }, _count: { _all: true } }),
    ]);
    const count = (rows: Array<{ branchId: string | null; _count: { _all: number } }>) => new Map(rows.map((r) => [r.branchId, r._count._all]));
    const [l, c, m, a] = [count(leads), count(customers), count(members), count(appointments)];
    return branches.map((b) => ({ ...b, counts: { openLeads: l.get(b.id) ?? 0, customers: c.get(b.id) ?? 0, members: m.get(b.id) ?? 0, appointmentsThisWeek: a.get(b.id) ?? 0 } }));
  }

  async updateBranch(ctx: Ctx, branchId: string, input: unknown) {
    requireUuid(branchId);
    const data = parse(z.object({
      name: z.string().trim().min(1).max(120).optional(),
      city: z.string().trim().max(100).nullable().optional(),
      timezone: z.string().trim().max(64).refine(isTimeZone, "Unknown time zone").nullable().optional(),
      active: z.boolean().optional(),
    }).strict(), input);
    return this.db.client.$transaction(async (tx) => {
      const before = await tx.branch.findFirst({ where: { id: branchId, organisationId: ctx.organisationId } });
      if (!before) throw new NotFoundException({ code: "BRANCH_NOT_FOUND", message: "Branch not found" });
      const branch = await tx.branch.update({ where: { organisationId_id: { organisationId: ctx.organisationId, id: branchId } }, data: { ...data, ...(data.city === "" ? { city: null } : {}) } });
      const changed = (Object.keys(data) as Array<keyof typeof data>).filter((k) => before[k] !== branch[k]);
      const action = changed.length === 1 && changed[0] === "active" ? (branch.active ? "branch.reactivated" : "branch.deactivated") : "branch.updated";
      if (changed.length) await this.audit.record(ctx, { action, objectType: "Branch", objectId: branch.id, metadata: { fields: changed } }, tx);
      return branch;
    }).catch(branchNameTaken);
  }

  async listConsents(organisationId: string, customerId: string) {
    requireUuid(customerId);
    await this.assertCustomer(organisationId, customerId, NotFoundException);
    // Includes consents given by customers later merged into this one (they keep their own customerId).
    const merged = await this.db.client.customer.findMany({ where: { organisationId, mergedIntoId: customerId }, select: { id: true } });
    return this.db.client.consentRecord.findMany({ where: { organisationId, customerId: { in: [customerId, ...merged.map((c) => c.id)] } }, orderBy: { occurredAt: "desc" } });
  }

  async recordConsent(ctx: Ctx, customerId: string, input: unknown) {
    requireUuid(customerId);
    const { organisationId } = ctx;
    const data = parse(z.object({
      channel: z.enum(["WHATSAPP", "EMAIL", "SMS", "PHONE"]), purpose: z.string().trim().min(1).max(120),
      action: z.enum(["GRANTED", "WITHDRAWN"]), source: z.string().trim().min(1).max(120),
      evidenceRef: z.string().max(500).optional(), policyVersion: z.string().max(40).optional(), occurredAt: z.coerce.date(),
    }), input);
    await this.assertCustomer(organisationId, customerId, NotFoundException);
    return this.db.client.$transaction(async (tx) => {
      const record = await tx.consentRecord.create({ data: { organisationId, customerId, ...data } });
      await this.audit.record(ctx, { action: `consent.${data.action.toLowerCase()}`, objectType: "Customer", objectId: customerId, metadata: { channel: data.channel, purpose: data.purpose } }, tx);
      return record;
    });
  }

  async dashboard(organisationId: string) {
    const waitingWhere = { organisationId, deletedAt: null, status: "OPEN" as const, firstContactAt: null };
    const week = new Date(Date.now() - 7 * 86_400_000);
    const [customers, openLeads, openTasks, overdueTasks, waitingFirstContact, waiting, feedback, lowMax] = await Promise.all([
      this.db.client.customer.count({ where: { organisationId, deletedAt: null } }),
      this.db.client.lead.count({ where: { organisationId, deletedAt: null, status: "OPEN" } }),
      this.db.client.followUpTask.count({ where: { organisationId, status: "OPEN" } }),
      this.db.client.followUpTask.count({ where: { organisationId, status: "OPEN", dueAt: { lt: new Date() } } }),
      this.db.client.lead.count({ where: waitingWhere }),
      // The longest-waiting recent enquiries (last 30 days), so the oldest forgotten ones don't crowd the list.
      this.db.client.lead.findMany({ where: { ...waitingWhere, createdAt: { gte: new Date(Date.now() - 30 * 24 * 3600_000) } }, orderBy: { createdAt: "asc" }, take: 6,
        select: { id: true, source: true, createdAt: true, customer: { select: { id: true, fullName: true } }, assignedUser: { select: { fullName: true } } } }),
      // Customer feedback answered in the last 7 days, for the notification bell.
      this.db.client.feedbackRequest.groupBy({ by: ["rating"], where: { organisationId, status: "ANSWERED", answeredAt: { gte: week } }, _count: { _all: true } }),
      this.db.client.feedbackSettings.findUnique({ where: { organisationId }, select: { lowRatingMax: true } }),
    ]);
    const low = lowMax?.lowRatingMax ?? 3;
    const newFeedback = { count: feedback.reduce((n, r) => n + r._count._all, 0), low: feedback.filter((r) => (r.rating ?? 0) <= low).reduce((n, r) => n + r._count._all, 0) };
    return { customers, openLeads, openTasks, overdueTasks, waitingFirstContact, waiting, newFeedback, attribution: "Counts are current records; conversion attribution is not included." };
  }

  async listCustomers(organisationId: string, query: Record<string, string | undefined>) {
    const filters = parse(z.object({
      q: z.string().max(100).optional(), status: z.enum(["PROSPECT", "ACTIVE", "INACTIVE"]).optional(),
      branchId: z.uuid().optional(), assignedUserId: z.uuid().optional(), cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(25),
    }), query);
    const qDigits = filters.q?.replace(/\D/g, "");
    const rows = await this.db.client.customer.findMany({
      where: {
        organisationId, deletedAt: null,
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.branchId ? { branchId: filters.branchId } : {}),
        ...(filters.assignedUserId ? { assignedUserId: filters.assignedUserId } : {}),
        ...(filters.q ? { OR: [
          { fullName: { contains: filters.q, mode: "insensitive" } },
          // Strip a leading 0 so local-format searches ("098765...") still match the stored +91 key.
          ...(qDigits ? [{ phoneNormalized: { contains: qDigits.replace(/^0+/, "") } }] : []),
          { emailNormalized: { contains: filters.q.toLowerCase() } },
        ] } : {}),
      }, orderBy: [...NEWEST_FIRST], take: filters.limit + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
    });
    return toPage(rows, filters.limit);
  }

  async createCustomer(ctx: Ctx, input: unknown) {
    const { organisationId } = ctx;
    const { customFields: fieldInput, ...data } = parse(CustomerInput, input);
    const [customFields] = await Promise.all([
      resolveCustomFields(this.db.client, organisationId, "CUSTOMER", fieldInput, null, "create"),
      data.branchId && this.assertBranch(organisationId, data.branchId),
      data.assignedUserId && this.assertMember(organisationId, data.assignedUserId),
    ]);
    const phone = data.phone ?? null;
    const phoneNormalized = normalizePhone(phone);
    const email = data.email?.toLowerCase() ?? null;
    return this.db.client.$transaction(async (tx) => {
      await lockContact(tx, organisationId, phoneNormalized, email);
      if (phoneNormalized || email) {
        const existing = await tx.customer.findFirst({ where: { organisationId, deletedAt: null, OR: [
          ...(phoneNormalized ? [{ phoneNormalized }] : []), ...(email ? [{ emailNormalized: email }] : []),
        ] }, select: { id: true, fullName: true } });
        if (existing) throw new ConflictException({ message: `${existing.fullName} already has this phone number or email.`, existingCustomerId: existing.id });
      }
      await assertWithinLimit(tx, organisationId, "customers");
      const customer = await tx.customer.create({ data: {
        organisationId, ...data, phone, phoneNormalized,
        email, emailNormalized: email, ...(customFields ? { customFields } : {}),
      } });
      await this.audit.record(ctx, { action: "customer.created", objectType: "Customer", objectId: customer.id }, tx);
      await this.webhooks.emit(tx, organisationId, "customer.created", { customer: { id: customer.id, fullName: customer.fullName, phone: customer.phone, email: customer.email, city: customer.city, source: customer.source } });
      return customer;
    });
  }

  async getCustomer(organisationId: string, id: string) {
    requireUuid(id);
    const customer = await this.db.client.customer.findFirst({ where: { organisationId, id, deletedAt: null }, include: { tagAssignments: { include: { tag: true } }, consents: { orderBy: { occurredAt: "desc" } }, leads: { where: { deletedAt: null }, orderBy: [...NEWEST_FIRST], take: 20 }, tasks: { where: { status: "OPEN" }, orderBy: { dueAt: "asc" }, take: 20 } } });
    if (!customer) throw new NotFoundException();
    // Consents given by customers merged into this one stay on their own rows (append-only evidence).
    const merged = await this.db.client.consentRecord.findMany({ where: { organisationId, customer: { mergedIntoId: id } }, orderBy: { occurredAt: "desc" } });
    if (merged.length) customer.consents = [...customer.consents, ...merged].sort((x, y) => +y.occurredAt - +x.occurredAt);
    return customer;
  }

  async updateCustomer(ctx: Ctx, id: string, input: unknown) {
    requireUuid(id);
    const { organisationId } = ctx;
    const { customFields: fieldInput, ...data } = parse(CustomerInput.partial(), input);
    const [existing] = await Promise.all([
      this.db.client.customer.findFirst({ where: { organisationId, id, deletedAt: null }, select: { customFields: true } }),
      data.branchId && this.assertBranch(organisationId, data.branchId),
      data.assignedUserId && this.assertMember(organisationId, data.assignedUserId),
    ]);
    if (!existing) throw new NotFoundException();
    const customFields = await resolveCustomFields(this.db.client, organisationId, "CUSTOMER", fieldInput, existing.customFields, "update");
    const phone = data.phone;
    const email = data.email === undefined ? undefined : data.email?.toLowerCase() ?? null;
    return this.db.client.$transaction(async (tx) => {
      const customer = await tx.customer.update({ where: { id }, data: {
        ...data, ...(phone !== undefined ? { phoneNormalized: normalizePhone(phone) } : {}),
        ...(email !== undefined ? { emailNormalized: email } : {}), email,
        ...(customFields ? { customFields } : {}),
      } });
      await this.audit.record(ctx, { action: "customer.updated", objectType: "Customer", objectId: id, metadata: { fields: [...changedFields(data), ...Object.keys(fieldInput ?? {}).map((k) => `custom.${k}`)] } }, tx);
      return customer;
    });
  }

  /**
   * Soft-deletes the customer together with their leads, and cancels their open
   * follow-ups, so dashboards and task lists stop counting work for a removed contact.
   * Caller needs the route's permission (see @RequirePermission), enforced by TenantGuard.
   */
  async deleteCustomer(ctx: Ctx, id: string) {
    requireUuid(id);
    const { organisationId } = ctx;
    const now = new Date();
    await this.db.client.$transaction(async (tx) => {
      const result = await tx.customer.updateMany({ where: { organisationId, id, deletedAt: null }, data: { deletedAt: now } });
      if (!result.count) throw new NotFoundException();
      const leads = await tx.lead.updateMany({ where: { organisationId, customerId: id, deletedAt: null }, data: { deletedAt: now } });
      const tasks = await tx.followUpTask.updateMany({
        where: { organisationId, status: "OPEN", OR: [{ customerId: id }, { lead: { customerId: id } }] },
        data: { status: "CANCELLED" },
      });
      await this.audit.record(ctx, { action: "customer.deleted", objectType: "Customer", objectId: id, metadata: { leadsDeleted: leads.count, tasksCancelled: tasks.count } }, tx);
    });
  }

  async listLeads(organisationId: string, query: Record<string, string | undefined>) {
    const filters = parse(z.object({
      stageId: z.uuid().optional(), status: z.enum(["OPEN", "CONVERTED", "LOST"]).optional(), pipelineId: z.uuid().optional(),
      assignedUserId: z.uuid().optional(), source: z.string().max(80).optional(), cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(25),
      teamCategoryId: z.union([z.uuid(), z.literal("none")]).optional(),
    }), query);
    const rows = await this.db.client.lead.findMany({
      where: { organisationId, deletedAt: null,
        ...(filters.pipelineId ? { stage: { pipelineId: filters.pipelineId } } : {}),
        ...(filters.stageId ? { stageId: filters.stageId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.assignedUserId ? { assignedUserId: filters.assignedUserId } : {}),
        ...(filters.source ? { source: filters.source } : {}),
        ...(filters.teamCategoryId ? { teamCategoryId: filters.teamCategoryId === "none" ? null : filters.teamCategoryId } : {}),
      }, include: { customer: true, stage: true, assignedUser: { select: { id: true, fullName: true } }, teamCategory: { select: { id: true, name: true, color: true } }, product: { select: { id: true, name: true } } },
      orderBy: [...NEWEST_FIRST], take: filters.limit + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
    });
    return toPage(rows, filters.limit);
  }

  async createLead(ctx: Ctx, input: unknown) {
    const { organisationId } = ctx;
    const data = parse(LeadInput, input);
    // Independent ownership checks run concurrently instead of one round-trip after another.
    const { customFields: fieldInput, ...rest } = data;
    const [stage, customFields] = await Promise.all([
      this.getStage(organisationId, data.stageId),
      resolveCustomFields(this.db.client, organisationId, "LEAD", fieldInput, null, "create"),
      this.assertCustomer(organisationId, data.customerId, BadRequestException),
      data.branchId && this.assertBranch(organisationId, data.branchId),
      data.assignedUserId && this.assertMember(organisationId, data.assignedUserId),
      data.teamCategoryId && this.assertCategory(organisationId, data.teamCategoryId),
      data.productId && this.assertProduct(organisationId, data.productId),
    ]);
    return this.db.client.$transaction(async (tx) => {
      const lead = await this.insertLead(tx, ctx, { ...rest, ...(customFields ? { customFields } : {}) }, stage);
      const customer = await tx.customer.findUnique({ where: { id: lead.customerId } });
      if (customer) await this.emitLeadCreated(tx, organisationId, lead, customer, false);
      return lead;
    });
  }

  /** Shared lead insert: derives status from the stage, writes the CREATED event and audit entry. */
  private async insertLead(tx: Prisma.TransactionClient, ctx: Ctx, data: Omit<Prisma.LeadUncheckedCreateInput, "organisationId" | "status" | "stageId">, stage: { id: string; outcome: StageOutcome; pipelineId: string }) {
    const { organisationId } = ctx;
    const status = statusForStage(stage);
    const lead = await tx.lead.create({ data: {
      ...data, organisationId, stageId: stage.id, status,
      ...(status === "CONVERTED" ? { convertedAt: new Date() } : status === "LOST" ? { lostAt: new Date() } : {}),
    } });
    await tx.leadEvent.create({ data: { organisationId, leadId: lead.id, actorUserId: ctx.userId, eventType: "CREATED", toValue: stage.id } });
    await this.audit.record(ctx, { action: "lead.created", objectType: "Lead", objectId: lead.id, metadata: { source: data.source } }, tx);
    const after = await this.automation.run(tx, ctx, "LEAD_CREATED", { ...lead, pipelineId: stage.pipelineId });
    return { ...lead, assignedUserId: after.assignedUserId, priority: after.priority as typeof lead.priority, teamCategoryId: after.teamCategoryId };
  }

  /**
   * Walk-in / phone-call capture in one step. Reuses an existing customer with the same
   * phone or email (so repeat callers do not create duplicates), then opens a lead in the
   * first open stage of the chosen (or default) pipeline.
   */
  async quickLead(ctx: Ctx, input: unknown, internal: { sourceDetail?: Prisma.InputJsonObject } = {}) {
    const { organisationId } = ctx;
    const { customFields: fieldInput, pipelineId, ...data } = parse(QuickLeadInput, input);
    const phoneNormalized = normalizePhone(data.phone);
    const email = data.email?.toLowerCase() ?? null;
    const [stage, customFields] = await Promise.all([
      this.db.client.leadStage.findFirst({ where: { organisationId, outcome: "OPEN", pipeline: pipelineId ? { id: pipelineId, archivedAt: null } : { isDefault: true } }, orderBy: { position: "asc" } }),
      resolveCustomFields(this.db.client, organisationId, "LEAD", fieldInput, null, "create"),
      data.branchId && this.assertBranch(organisationId, data.branchId),
      data.assignedUserId && this.assertMember(organisationId, data.assignedUserId),
      data.teamCategoryId && this.assertCategory(organisationId, data.teamCategoryId),
      data.productId && this.assertProduct(organisationId, data.productId),
    ]);
    if (!stage) throw new BadRequestException("That pipeline has no open stage");
    const created = await this.db.client.$transaction(async (tx) => {
      await lockContact(tx, organisationId, phoneNormalized, email);
      let customer = await tx.customer.findFirst({ where: { organisationId, deletedAt: null, OR: [
        ...(phoneNormalized ? [{ phoneNormalized }] : []), ...(email ? [{ emailNormalized: email }] : []),
      ] } });
      const existingCustomer = Boolean(customer);
      if (!customer) {
        await assertWithinLimit(tx, organisationId, "customers");
        customer = await tx.customer.create({ data: {
          organisationId, fullName: data.fullName, phone: data.phone ?? null, phoneNormalized, email, emailNormalized: email,
          city: data.city ?? null, companyName: data.companyName || null, source: data.source, branchId: data.branchId ?? null, assignedUserId: data.assignedUserId ?? null,
        } });
        await this.audit.record(ctx, { action: "customer.created", objectType: "Customer", objectId: customer.id, metadata: { via: "quick_lead" } }, tx);
      }
      const lead = await this.insertLead(tx, ctx, {
        customerId: customer.id, source: data.source, priority: data.priority,
        branchId: data.branchId ?? null, assignedUserId: data.assignedUserId ?? null, teamCategoryId: data.teamCategoryId ?? null, ...(customFields ? { customFields } : {}),
        enquiryMessage: data.enquiryMessage || null, productId: data.productId ?? null, ...(internal.sourceDetail ? { sourceDetail: internal.sourceDetail } : {}),
      }, stage);
      await this.emitLeadCreated(tx, organisationId, lead, customer, !existingCustomer);
      return { lead, customer, existingCustomer };
    });
    return created;
  }

  async updateLead(ctx: Ctx, id: string, input: unknown) {
    requireUuid(id);
    const { organisationId } = ctx;
    const schema = z.object({
      stageId: z.uuid().optional(), assignedUserId: z.uuid().nullable().optional(), teamCategoryId: z.uuid().nullable().optional(),
      priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).optional(), followUpAt: z.coerce.date().nullable().optional(),
      status: z.enum(["OPEN", "CONVERTED", "LOST"]).optional(), lostReason: z.string().max(240).optional(),
      lostReasonCode: z.enum(LOST_REASONS).nullable().optional(),
      enquiryMessage: z.string().trim().max(2000).nullable().optional(), productId: z.uuid().nullable().optional(),
      customFields: z.record(z.string(), z.unknown()).optional(),
    });
    const { status: requestedStatus, customFields: fieldInput, ...data } = parse(schema, input);
    const [current] = await Promise.all([
      this.db.client.lead.findFirst({ where: { organisationId, id, deletedAt: null }, include: { stage: true } }),
      data.assignedUserId && this.assertMember(organisationId, data.assignedUserId),
      data.teamCategoryId && this.assertCategory(organisationId, data.teamCategoryId),
      data.productId && this.assertProduct(organisationId, data.productId),
    ]);
    if (!current) throw new NotFoundException();
    const customFields = await resolveCustomFields(this.db.client, organisationId, "LEAD", fieldInput, current.customFields, "update");

    // Stage and status must agree: resolve whichever one was sent into the other
    // (a status-only change moves the lead within its current pipeline).
    let stage = current.stage;
    if (data.stageId) stage = await this.getStage(organisationId, data.stageId);
    else if (requestedStatus && requestedStatus !== statusForStage(stage)) stage = await this.stageForStatus(organisationId, current.stage.pipelineId, requestedStatus);
    const status = statusForStage(stage);
    if (requestedStatus && requestedStatus !== status) throw new BadRequestException(`Stage "${stage.name}" does not match status ${requestedStatus}`);
    if ((data.lostReason !== undefined || data.lostReasonCode) && status !== "LOST") throw new BadRequestException({ code: "LOST_REASON_NOT_LOST", message: "A lost reason can only be set on a lost lead" });
    if (data.enquiryMessage === "") data.enquiryMessage = null;

    const now = new Date();
    const result = await this.db.client.$transaction(async (tx) => {
      const updated = await tx.lead.update({ where: { id }, data: {
        ...data, stageId: stage.id, status, ...(customFields ? { customFields } : {}),
        ...(status !== current.status ? {
          convertedAt: status === "CONVERTED" ? now : null,
          lostAt: status === "LOST" ? now : null,
          ...(status !== "LOST" ? { lostReason: null, lostReasonCode: null } : {}),
        } : {}),
        ...(stage.id !== current.stageId && !current.firstContactAt ? { firstContactAt: now } : {}),
      } });
      const actorUserId = ctx.userId;
      const events: Prisma.LeadEventCreateManyInput[] = [];
      if (stage.id !== current.stageId) events.push({ organisationId, leadId: id, actorUserId, eventType: "STAGE_CHANGED", fromValue: current.stageId, toValue: stage.id });
      if (data.assignedUserId !== undefined && data.assignedUserId !== current.assignedUserId) events.push({ organisationId, leadId: id, actorUserId, eventType: "ASSIGNED", fromValue: current.assignedUserId, toValue: data.assignedUserId });
      if (status !== current.status) events.push({ organisationId, leadId: id, actorUserId, eventType: "STATUS_CHANGED", fromValue: current.status, toValue: status });
      if (events.length) await tx.leadEvent.createMany({ data: events });
      if (status !== current.status) {
        if (status === "CONVERTED") await scheduleFeedback(tx, organisationId, "LEAD_WON", updated.customerId, { leadId: id });
        else if (status === "LOST") await scheduleFeedback(tx, organisationId, "LEAD_LOST", updated.customerId, { leadId: id });
        if (current.status !== "OPEN") await cancelFeedback(tx, organisationId, { leadId: id }, status === "OPEN" ? "The lead was reopened" : "The lead's outcome changed");
      }
      if (stage.id !== current.stageId) {
        const after = await this.automation.run(tx, ctx, "LEAD_STAGE_CHANGED", { ...updated, pipelineId: stage.pipelineId }, { toStageId: stage.id });
        Object.assign(updated, { assignedUserId: after.assignedUserId, priority: after.priority, teamCategoryId: after.teamCategoryId });
      }
      await this.audit.record(ctx, { action: "lead.updated", objectType: "Lead", objectId: id, metadata: { fields: changedFields({ ...data, stageId: stage.id !== current.stageId ? stage.id : undefined, status: status !== current.status ? status : undefined }) } }, tx);
      if (stage.id !== current.stageId) {
        await this.webhooks.emit(tx, organisationId, "lead.stage_changed", { lead: { id, customerId: updated.customerId, fromStageId: current.stageId, toStageId: stage.id, toStageName: stage.name, status: updated.status, assignedUserId: updated.assignedUserId } });
      }
      return updated;
    });
    return result;
  }

  async getLead(organisationId: string, id: string) {
    requireUuid(id);
    const lead = await this.db.client.lead.findFirst({ where: { organisationId, id, deletedAt: null }, include: {
      customer: true, stage: true, events: { orderBy: { createdAt: "desc" } },
      assignedUser: { select: { id: true, fullName: true } }, teamCategory: { select: { id: true, name: true, color: true } }, product: { select: { id: true, name: true } },
    } });
    if (!lead) throw new NotFoundException();
    return lead;
  }

  async listTasks(organisationId: string, query: Record<string, string | undefined>) {
    const filters = parse(z.object({
      status: z.enum(["OPEN", "COMPLETED", "CANCELLED"]).optional(), assignedUserId: z.uuid().optional(),
      dueBefore: z.coerce.date().optional(), dueAfter: z.coerce.date().optional(), cursor: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
    }), query);
    const rows = await this.db.client.followUpTask.findMany({ where: { organisationId,
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.assignedUserId ? { assignedUserId: filters.assignedUserId } : {}),
      ...(filters.dueBefore || filters.dueAfter ? { dueAt: { ...(filters.dueAfter ? { gte: filters.dueAfter } : {}), ...(filters.dueBefore ? { lte: filters.dueBefore } : {}) } } : {}),
    }, include: { customer: { select: { id: true, fullName: true, phone: true } }, lead: { select: { id: true, status: true } } },
      orderBy: [{ dueAt: "asc" }, { id: "asc" }], take: filters.limit + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}), });
    return toPage(rows, filters.limit);
  }

  async createTask(ctx: Ctx, input: unknown) {
    const { organisationId } = ctx;
    const data = parse(TaskInput, input);
    if (!data.customerId && !data.leadId) throw new BadRequestException("A task must be linked to a customer or lead");
    await Promise.all([
      data.customerId && this.assertCustomer(organisationId, data.customerId, BadRequestException),
      data.leadId && this.assertLead(organisationId, data.leadId),
      data.branchId && this.assertBranch(organisationId, data.branchId),
      data.assignedUserId && this.assertMember(organisationId, data.assignedUserId),
    ]);
    return this.db.client.$transaction(async (tx) => {
      const task = await tx.followUpTask.create({ data: { organisationId, ...data } });
      await this.audit.record(ctx, { action: "task.created", objectType: "FollowUpTask", objectId: task.id }, tx);
      return task;
    });
  }

  async updateTask(ctx: Ctx, id: string, input: unknown) {
    requireUuid(id);
    const { organisationId } = ctx;
    const data = parse(z.object({ title: z.string().trim().min(1).max(180).optional(), dueAt: z.coerce.date().optional(), assignedUserId: z.uuid().nullable().optional(), status: z.enum(["OPEN", "COMPLETED", "CANCELLED"]).optional() }), input);
    const [existing] = await Promise.all([
      this.db.client.followUpTask.findFirst({ where: { organisationId, id }, select: { id: true } }),
      data.assignedUserId && this.assertMember(organisationId, data.assignedUserId),
    ]);
    if (!existing) throw new NotFoundException();
    return this.db.client.$transaction(async (tx) => {
      const before = await tx.followUpTask.findUniqueOrThrow({ where: { id }, select: { status: true } });
      const task = await tx.followUpTask.update({ where: { id }, data: { ...data, ...(data.status === "COMPLETED" ? { completedAt: new Date() } : data.status ? { completedAt: null } : {}) } });
      if (data.status && data.status !== before.status) {
        // Follow-ups that answer a low rating don't ask for feedback again.
        const fromFeedback = await tx.feedbackRequest.findFirst({ where: { organisationId, followUpTaskId: id }, select: { id: true } });
        const customerId = task.customerId ?? (task.leadId ? (await tx.lead.findFirst({ where: { organisationId, id: task.leadId }, select: { customerId: true } }))?.customerId : null);
        if (data.status === "COMPLETED" && customerId && !fromFeedback) await scheduleFeedback(tx, organisationId, "FOLLOW_UP_DONE", customerId, { taskId: id });
        if (before.status === "COMPLETED") await cancelFeedback(tx, organisationId, { taskId: id }, "The follow-up was reopened");
      }
      await this.audit.record(ctx, { action: "task.updated", objectType: "FollowUpTask", objectId: id, metadata: { fields: changedFields(data) } }, tx);
      return task;
    });
  }

  private async assertCustomer(organisationId: string, id: string, error: typeof NotFoundException | typeof BadRequestException) {
    if (!await this.db.client.customer.findFirst({ where: { organisationId, id, deletedAt: null }, select: { id: true } })) {
      throw error === NotFoundException ? new NotFoundException() : new BadRequestException("Customer not found in this organisation");
    }
  }
  private async assertLead(organisationId: string, id: string) {
    if (!await this.db.client.lead.findFirst({ where: { organisationId, id, deletedAt: null }, select: { id: true } })) throw new BadRequestException("Lead not found in this organisation");
  }
  private async assertBranch(organisationId: string, branchId: string) {
    if (!await this.db.client.branch.findFirst({ where: { organisationId, id: branchId, active: true }, select: { id: true } })) throw new BadRequestException("Branch not found in this organisation");
  }
  private async assertMember(organisationId: string, userId: string) {
    if (!await this.db.client.membership.findFirst({ where: { organisationId, userId, status: "ACTIVE" }, select: { id: true } })) throw new BadRequestException("Assignee is not an active member of this organisation");
  }
  private async assertProduct(organisationId: string, productId: string) {
    const found = await this.db.client.knowledgeProduct.findFirst({ where: { organisationId, id: productId }, select: { id: true } });
    if (!found) throw new BadRequestException({ code: "PRODUCT_NOT_FOUND", message: "That product isn't in this organisation's Company knowledge" });
  }

  private async assertCategory(organisationId: string, teamCategoryId: string) {
    if (!await this.db.client.teamCategory.findFirst({ where: { organisationId, id: teamCategoryId }, select: { id: true } })) throw new BadRequestException("Team category not found in this organisation");
  }
  private async getStage(organisationId: string, stageId: string) {
    const stage = await this.db.client.leadStage.findFirst({ where: { organisationId, id: stageId } });
    if (!stage) throw new BadRequestException("Stage not found in this organisation");
    return stage;
  }
  /** OPEN → first open stage; CONVERTED/LOST → first WON/LOST stage, within the given pipeline. */
  private async stageForStatus(organisationId: string, pipelineId: string, status: LeadStatus) {
    const stages = await this.db.client.leadStage.findMany({ where: { organisationId, pipelineId }, orderBy: { position: "asc" } });
    const stage = stages.find((candidate) => statusForStage(candidate) === status);
    if (!stage) throw new BadRequestException(`No stage is configured for status ${status}`);
    return stage;
  }
}
