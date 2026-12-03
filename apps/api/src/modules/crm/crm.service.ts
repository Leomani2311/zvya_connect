import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { DatabaseService } from "../core/database.service.js";

const CustomerInput = z.object({
  fullName: z.string().trim().min(1).max(180),
  phone: z.string().trim().max(32).optional().nullable(),
  email: z.email().trim().max(320).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  source: z.string().trim().max(80).optional().nullable(),
  preferredChannel: z.enum(["WHATSAPP", "EMAIL", "SMS", "PHONE"]).optional().nullable(),
  branchId: z.uuid().optional().nullable(),
  assignedUserId: z.uuid().optional().nullable(),
  status: z.enum(["PROSPECT", "ACTIVE", "INACTIVE"]).optional(),
});
const LeadInput = z.object({
  customerId: z.uuid(), branchId: z.uuid().optional().nullable(), stageId: z.uuid(),
  assignedUserId: z.uuid().optional().nullable(), source: z.string().trim().min(1).max(80),
  priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).default("NORMAL"), followUpAt: z.coerce.date().optional().nullable(),
});
const TaskInput = z.object({
  title: z.string().trim().min(1).max(180), dueAt: z.coerce.date(),
  customerId: z.uuid().optional().nullable(), leadId: z.uuid().optional().nullable(),
  branchId: z.uuid().optional().nullable(), assignedUserId: z.uuid().optional().nullable(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException({ code: "VALIDATION_ERROR", issues: result.error.issues.map(({ path, code, message }) => ({ path, code, message })) });
  return result.data;
}

function requireUuid(value: string) {
  if (!z.uuid().safeParse(value).success) throw new NotFoundException();
  return value;
}

@Injectable()
export class CrmService {
  constructor(private readonly db: DatabaseService) {}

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
      select: { id: true, name: true, timezone: true, industry: true, gstin: true, publicLeadKey: true },
    });
    if (!organisation) throw new NotFoundException();
    return organisation;
  }

  async updateOrganisationSettings(organisationId: string, role: string, input: unknown) {
    if (!(["OWNER", "ADMIN"] as string[]).includes(role)) throw new ForbiddenException("Only organisation owners and admins can change settings");
    const data = parse(z.object({
      name: z.string().trim().min(2).max(180).optional(),
      timezone: z.string().trim().min(1).max(64).optional(),
      industry: z.string().trim().max(80).nullable().optional(),
      gstin: z.string().trim().max(15).nullable().optional(),
    }), input);
    return this.db.client.organisation.update({ where: { id: organisationId }, data,
      select: { id: true, name: true, timezone: true, industry: true, gstin: true, publicLeadKey: true },
    });
  }

  async captureWebsiteLead(publicKey: string, input: unknown) {
    const schema = z.object({
      fullName: z.string().trim().min(1).max(180), phone: z.string().trim().max(32).optional(),
      email: z.email().trim().max(320).optional(), city: z.string().trim().max(100).optional(),
      website: z.string().max(200).optional(),
    }).refine((value) => Boolean(value.phone || value.email), { message: "Add a phone number or email address" });
    const data = parse(schema, input);
    if (data.website) return { accepted: true };
    if (!z.uuid().safeParse(publicKey).success) throw new NotFoundException();
    const organisation = await this.db.client.organisation.findFirst({
      where: { publicLeadKey: publicKey, status: "ACTIVE", deletedAt: null }, select: { id: true },
    });
    if (!organisation) throw new NotFoundException();
    const organisationId = organisation.id;
    const phone = data.phone ?? null;
    const phoneNormalized = phone?.replace(/\D/g, "") || null;
    const email = data.email?.toLowerCase() ?? null;
    const now = new Date();
    return this.db.client.$transaction(async (tx) => {
      const duplicateWhere = phoneNormalized || email ? {
        organisationId, deletedAt: null,
        OR: [
          ...(phoneNormalized ? [{ phoneNormalized }] : []),
          ...(email ? [{ emailNormalized: email }] : []),
        ],
      } : null;
      const customer = duplicateWhere ? await tx.customer.findFirst({ where: duplicateWhere }) : null;
      if (customer) {
        const recent = await tx.lead.findFirst({
          where: { organisationId, customerId: customer.id, source: "Website", createdAt: { gte: new Date(now.getTime() - 2 * 60 * 1000) } },
          select: { id: true },
        });
        if (recent) return { accepted: true };
      }
      const [stage, branch, owner] = await Promise.all([
        tx.leadStage.findFirst({ where: { organisationId }, orderBy: { position: "asc" } }),
        tx.branch.findFirst({ where: { organisationId, active: true }, orderBy: { createdAt: "asc" } }),
        tx.membership.findFirst({ where: { organisationId, role: "OWNER", status: "ACTIVE" }, select: { userId: true } }),
      ]);
      if (!stage) throw new BadRequestException("This organisation has no active lead stage");
      const contact = customer ?? await tx.customer.create({ data: {
        organisationId, branchId: branch?.id, assignedUserId: owner?.userId,
        fullName: data.fullName, phone, phoneNormalized, email, emailNormalized: email,
        city: data.city ?? null, source: "Website", status: "PROSPECT",
      } });
      const lead = await tx.lead.create({ data: {
        organisationId, branchId: branch?.id, customerId: contact.id, stageId: stage.id,
        assignedUserId: owner?.userId, source: "Website", priority: "NORMAL", status: "OPEN",
      } });
      await tx.leadEvent.create({ data: { organisationId, leadId: lead.id, eventType: "CREATED", toValue: stage.id } });
      return { accepted: true };
    });
  }

  listStages(organisationId: string) {
    return this.db.client.leadStage.findMany({ where: { organisationId }, orderBy: { position: "asc" } });
  }

  listBranches(organisationId: string) {
    return this.db.client.branch.findMany({ where: { organisationId, active: true }, orderBy: { name: "asc" } });
  }

  async createBranch(organisationId: string, input: unknown) {
    const data = parse(z.object({ name: z.string().trim().min(1).max(120), city: z.string().trim().max(100).optional(), timezone: z.string().trim().max(64).optional() }), input);
    return this.db.client.branch.create({ data: { organisationId, ...data } });
  }

  async listConsents(organisationId: string, customerId: string) {
    requireUuid(customerId);
    const customer = await this.db.client.customer.findFirst({ where: { organisationId, id: customerId, deletedAt: null }, select: { id: true } });
    if (!customer) throw new NotFoundException();
    return this.db.client.consentRecord.findMany({ where: { organisationId, customerId }, orderBy: { occurredAt: "desc" } });
  }

  async recordConsent(organisationId: string, customerId: string, input: unknown) {
    requireUuid(customerId);
    const data = parse(z.object({
      channel: z.enum(["WHATSAPP", "EMAIL", "SMS", "PHONE"]), purpose: z.string().trim().min(1).max(120),
      action: z.enum(["GRANTED", "WITHDRAWN"]), source: z.string().trim().min(1).max(120),
      evidenceRef: z.string().max(500).optional(), policyVersion: z.string().max(40).optional(), occurredAt: z.coerce.date(),
    }), input);
    const customer = await this.db.client.customer.findFirst({ where: { organisationId, id: customerId, deletedAt: null }, select: { id: true } });
    if (!customer) throw new NotFoundException();
    return this.db.client.consentRecord.create({ data: { organisationId, customerId, ...data } });
  }

  async dashboard(organisationId: string) {
    const [customers, openLeads, openTasks, overdueTasks] = await Promise.all([
      this.db.client.customer.count({ where: { organisationId, deletedAt: null } }),
      this.db.client.lead.count({ where: { organisationId, deletedAt: null, status: "OPEN" } }),
      this.db.client.followUpTask.count({ where: { organisationId, status: "OPEN" } }),
      this.db.client.followUpTask.count({ where: { organisationId, status: "OPEN", dueAt: { lt: new Date() } } }),
    ]);
    return { customers, openLeads, openTasks, overdueTasks, attribution: "Counts are current records; conversion attribution is not included." };
  }

  async listCustomers(organisationId: string, query: Record<string, string | undefined>) {
    const filters = parse(z.object({
      q: z.string().max(100).optional(), status: z.enum(["PROSPECT", "ACTIVE", "INACTIVE"]).optional(),
      branchId: z.uuid().optional(), assignedUserId: z.uuid().optional(), cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(25),
    }), query);
    const limit = filters.limit;
    const rows = await this.db.client.customer.findMany({
      where: {
        organisationId, deletedAt: null,
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.branchId ? { branchId: filters.branchId } : {}),
        ...(filters.assignedUserId ? { assignedUserId: filters.assignedUserId } : {}),
        ...(filters.q ? { OR: [
          { fullName: { contains: filters.q, mode: "insensitive" } },
          ...(filters.q.replace(/\D/g, "") ? [{ phoneNormalized: { contains: filters.q.replace(/\D/g, "") } }] : []),
          { emailNormalized: { contains: filters.q.toLowerCase() } },
        ] } : {}),
      }, orderBy: { createdAt: "desc" }, take: limit + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const data = rows.slice(0, limit);
    return { data, nextCursor: hasMore ? data.at(-1)?.id ?? null : null };
  }

  async createCustomer(organisationId: string, input: unknown) {
    const data = parse(CustomerInput, input);
    if (data.branchId) await this.assertBranch(organisationId, data.branchId);
    if (data.assignedUserId) await this.assertMember(organisationId, data.assignedUserId);
    const phone = data.phone ?? null;
    const email = data.email?.toLowerCase() ?? null;
    return this.db.client.customer.create({ data: {
      organisationId, ...data, phone, phoneNormalized: phone?.replace(/\D/g, "") || null,
      email, emailNormalized: email,
    } });
  }

  async getCustomer(organisationId: string, id: string) {
    requireUuid(id);
    const customer = await this.db.client.customer.findFirst({ where: { organisationId, id, deletedAt: null }, include: { tagAssignments: { include: { tag: true } }, consents: { orderBy: { occurredAt: "desc" } }, leads: { where: { deletedAt: null }, orderBy: { createdAt: "desc" }, take: 20 }, tasks: { where: { status: "OPEN" }, orderBy: { dueAt: "asc" }, take: 20 } } });
    if (!customer) throw new NotFoundException();
    return customer;
  }

  async updateCustomer(organisationId: string, id: string, input: unknown) {
    requireUuid(id);
    const data = parse(CustomerInput.partial(), input);
    if (data.branchId) await this.assertBranch(organisationId, data.branchId);
    if (data.assignedUserId) await this.assertMember(organisationId, data.assignedUserId);
    const existing = await this.db.client.customer.findFirst({ where: { organisationId, id, deletedAt: null }, select: { id: true } });
    if (!existing) throw new NotFoundException();
    const phone = data.phone;
    const email = data.email === undefined ? undefined : data.email?.toLowerCase() ?? null;
    return this.db.client.customer.update({ where: { id }, data: {
      ...data, ...(phone !== undefined ? { phoneNormalized: phone?.replace(/\D/g, "") || null } : {}),
      ...(email !== undefined ? { emailNormalized: email } : {}), email,
    } });
  }

  async deleteCustomer(organisationId: string, id: string) {
    requireUuid(id);
    const result = await this.db.client.customer.updateMany({ where: { organisationId, id, deletedAt: null }, data: { deletedAt: new Date() } });
    if (!result.count) throw new NotFoundException();
  }

  async listLeads(organisationId: string, query: Record<string, string | undefined>) {
    const filters = parse(z.object({
      stageId: z.uuid().optional(), status: z.enum(["OPEN", "CONVERTED", "LOST"]).optional(),
      assignedUserId: z.uuid().optional(), source: z.string().max(80).optional(), cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(25),
    }), query);
    const limit = filters.limit;
    const data = await this.db.client.lead.findMany({
      where: { organisationId, deletedAt: null,
        ...(filters.stageId ? { stageId: filters.stageId } : {}),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.assignedUserId ? { assignedUserId: filters.assignedUserId } : {}),
        ...(filters.source ? { source: filters.source } : {}),
      }, include: { customer: true, stage: true, assignedUser: { select: { id: true, fullName: true } } },
      orderBy: { createdAt: "desc" }, take: limit + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
    });
    const hasMore = data.length > limit;
    const page = data.slice(0, limit);
    return { data: page, nextCursor: hasMore ? page.at(-1)?.id ?? null : null };
  }

  async createLead(organisationId: string, input: unknown) {
    const data = parse(LeadInput, input);
    const customer = await this.db.client.customer.findFirst({ where: { organisationId, id: data.customerId, deletedAt: null }, select: { id: true } });
    if (!customer) throw new BadRequestException("Customer not found in this organisation");
    await this.assertStage(organisationId, data.stageId);
    if (data.branchId) await this.assertBranch(organisationId, data.branchId);
    if (data.assignedUserId) await this.assertMember(organisationId, data.assignedUserId);
    return this.db.client.$transaction(async (tx) => {
      const lead = await tx.lead.create({ data: { organisationId, ...data } });
      await tx.leadEvent.create({ data: { organisationId, leadId: lead.id, eventType: "CREATED", toValue: data.stageId } });
      return lead;
    });
  }

  async updateLead(organisationId: string, id: string, input: unknown) {
    requireUuid(id);
    const schema = z.object({
      stageId: z.uuid().optional(), assignedUserId: z.uuid().nullable().optional(),
      priority: z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]).optional(), followUpAt: z.coerce.date().nullable().optional(),
      status: z.enum(["OPEN", "CONVERTED", "LOST"]).optional(), lostReason: z.string().max(240).optional(),
    });
    const data = parse(schema, input);
    const current = await this.db.client.lead.findFirst({ where: { organisationId, id, deletedAt: null } });
    if (!current) throw new NotFoundException();
    if (data.stageId) await this.assertStage(organisationId, data.stageId);
    if (data.assignedUserId) await this.assertMember(organisationId, data.assignedUserId);
    return this.db.client.$transaction(async (tx) => {
      const updated = await tx.lead.update({ where: { id }, data: {
        ...data, ...(data.status ? { convertedAt: data.status === "CONVERTED" ? new Date() : null, lostAt: data.status === "LOST" ? new Date() : null } : {}),
      } });
      if (data.stageId && data.stageId !== current.stageId) await tx.leadEvent.create({ data: { organisationId, leadId: id, eventType: "STAGE_CHANGED", fromValue: current.stageId, toValue: data.stageId } });
      if (data.assignedUserId !== undefined && data.assignedUserId !== current.assignedUserId) await tx.leadEvent.create({ data: { organisationId, leadId: id, eventType: "ASSIGNED", fromValue: current.assignedUserId, toValue: data.assignedUserId } });
      if (data.status && data.status !== current.status) await tx.leadEvent.create({ data: { organisationId, leadId: id, eventType: "STATUS_CHANGED", fromValue: current.status, toValue: data.status } });
      return updated;
    });
  }

  async getLead(organisationId: string, id: string) {
    requireUuid(id);
    const lead = await this.db.client.lead.findFirst({ where: { organisationId, id, deletedAt: null }, include: {
      customer: true, stage: true, events: { orderBy: { createdAt: "desc" } },
      assignedUser: { select: { id: true, fullName: true } },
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
    const limit = filters.limit;
    const tasks = await this.db.client.followUpTask.findMany({ where: { organisationId,
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.assignedUserId ? { assignedUserId: filters.assignedUserId } : {}),
      ...(filters.dueBefore || filters.dueAfter ? { dueAt: { ...(filters.dueAfter ? { gte: filters.dueAfter } : {}), ...(filters.dueBefore ? { lte: filters.dueBefore } : {}) } } : {}),
    }, include: { customer: { select: { id: true, fullName: true, phone: true } }, lead: { select: { id: true, status: true } } }, orderBy: { dueAt: "asc" }, take: limit + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}), });
    const hasMore = tasks.length > limit;
    const data = tasks.slice(0, limit);
    return { data, nextCursor: hasMore ? data.at(-1)?.id ?? null : null };
  }

  async createTask(organisationId: string, input: unknown) {
    const data = parse(TaskInput, input);
    if (!data.customerId && !data.leadId) throw new BadRequestException("A task must be linked to a customer or lead");
    if (data.customerId && !await this.db.client.customer.findFirst({ where: { organisationId, id: data.customerId, deletedAt: null }, select: { id: true } })) throw new BadRequestException("Customer not found in this organisation");
    if (data.leadId && !await this.db.client.lead.findFirst({ where: { organisationId, id: data.leadId, deletedAt: null }, select: { id: true } })) throw new BadRequestException("Lead not found in this organisation");
    if (data.branchId) await this.assertBranch(organisationId, data.branchId);
    if (data.assignedUserId) await this.assertMember(organisationId, data.assignedUserId);
    return this.db.client.followUpTask.create({ data: { organisationId, ...data } });
  }

  async updateTask(organisationId: string, id: string, input: unknown) {
    requireUuid(id);
    const data = parse(z.object({ title: z.string().trim().min(1).max(180).optional(), dueAt: z.coerce.date().optional(), assignedUserId: z.uuid().nullable().optional(), status: z.enum(["OPEN", "COMPLETED", "CANCELLED"]).optional() }), input);
    const existing = await this.db.client.followUpTask.findFirst({ where: { organisationId, id }, select: { id: true } });
    if (!existing) throw new NotFoundException();
    if (data.assignedUserId) await this.assertMember(organisationId, data.assignedUserId);
    return this.db.client.followUpTask.update({ where: { id }, data: { ...data, ...(data.status === "COMPLETED" ? { completedAt: new Date() } : data.status ? { completedAt: null } : {}) } });
  }

  private async assertBranch(organisationId: string, branchId: string) {
    if (!await this.db.client.branch.findFirst({ where: { organisationId, id: branchId, active: true }, select: { id: true } })) throw new BadRequestException("Branch not found in this organisation");
  }
  private async assertMember(organisationId: string, userId: string) {
    if (!await this.db.client.membership.findFirst({ where: { organisationId, userId, status: "ACTIVE" }, select: { id: true } })) throw new BadRequestException("Assignee is not an active member of this organisation");
  }
  private async assertStage(organisationId: string, stageId: string) {
    if (!await this.db.client.leadStage.findFirst({ where: { organisationId, id: stageId }, select: { id: true } })) throw new BadRequestException("Stage not found in this organisation");
  }
}
