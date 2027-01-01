import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import type { Prisma } from "@zyva/database";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import { assertWithinLimit } from "../core/limits.js";
import type { Ctx } from "../core/request-context.js";
import { parse } from "../core/validation.js";
import { normalizePhone } from "../crm/crm.service.js";
import { csvRow, parseCsv } from "./csv.js";

const MAX_IMPORT_ROWS = 5000;

/** Accepted header spellings for each customer field (lower-case, spaces/underscores ignored). */
const HEADER_ALIASES: Record<string, string[]> = {
  fullName: ["fullname", "name", "customername", "patientname", "contactname"],
  phone: ["phone", "mobile", "phonenumber", "mobilenumber", "contactnumber", "whatsapp"],
  email: ["email", "emailaddress", "mail"],
  city: ["city", "location", "town"],
  companyName: ["company", "companyname", "organisation", "organization", "business", "businessname"],
  source: ["source", "leadsource", "channel"],
  status: ["status"],
};

const ImportRow = z.object({
  fullName: z.string().trim().min(1, "Name is required").max(180),
  phone: z.string().trim().max(32).optional(),
  email: z.email("Invalid email").trim().max(320).optional(),
  city: z.string().trim().max(100).optional(),
  companyName: z.string().trim().max(200).optional(),
  source: z.string().trim().max(80).optional(),
  status: z.enum(["PROSPECT", "ACTIVE", "INACTIVE"]).optional(),
}).refine((row) => Boolean(row.phone || row.email), { message: "Phone or email is required" });

export type ImportRowResult = {
  row: number; // 1-based line number in the file, counting the header as row 1
  status: "ready" | "invalid" | "duplicate_in_file" | "existing_customer";
  fullName: string;
  messages: string[];
  matchesRow?: number;
  matchesCustomerId?: string;
};

/** Union-find with path compression, used to group duplicate customers that share a phone OR an email. */
class DisjointSet {
  private parent = new Map<string, string>();
  find(x: string): string {
    let root = x;
    while (this.parent.has(root) && this.parent.get(root) !== root) root = this.parent.get(root)!;
    // Path compression: point every node on the walk straight at the root.
    while (x !== root) { const next = this.parent.get(x) ?? root; this.parent.set(x, root); x = next; }
    if (!this.parent.has(root)) this.parent.set(root, root);
    return root;
  }
  union(a: string, b: string) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.parent.set(rb, ra); }
}

@Injectable()
export class DataService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  /** Validate a CSV and classify every row without writing anything. */
  async previewImport(organisationId: string, input: unknown) {
    const { csv } = parse(z.object({ csv: z.string().min(1, "The file is empty").max(3_000_000, "File is larger than 3 MB") }), input);
    let table: string[][];
    try { table = parseCsv(csv); } catch (error) { throw new BadRequestException(`Could not read CSV: ${(error as Error).message}`); }
    const [header, ...body] = table;
    if (!header) throw new BadRequestException("The file is empty");
    if (body.length > MAX_IMPORT_ROWS) throw new BadRequestException(`Import up to ${MAX_IMPORT_ROWS} rows at a time (file has ${body.length})`);

    // Map each column to a field once: O(columns), then O(1) per cell.
    const columnFor = new Map<string, number>();
    header.forEach((title, index) => {
      const key = title.toLowerCase().replace(/[\s_\-]/g, "");
      for (const [field, aliases] of Object.entries(HEADER_ALIASES)) if (aliases.includes(key) && !columnFor.has(field)) columnFor.set(field, index);
    });
    if (!columnFor.has("fullName")) throw new BadRequestException("Add a 'Name' column (also accepted: Full name, Customer name)");
    if (!columnFor.has("phone") && !columnFor.has("email")) throw new BadRequestException("Add a 'Phone' or 'Email' column");

    const parsed = body.map((cells, index) => {
      const raw: Record<string, string | undefined> = {};
      for (const [field, column] of columnFor) {
        const value = cells[column]?.trim();
        if (value) raw[field] = field === "status" ? value.toUpperCase() : value;
      }
      const result = ImportRow.safeParse(raw);
      return { row: index + 2, raw, result };
    });

    // One query for all existing matches instead of one per row; then O(1) Map lookups.
    const phones = new Set<string>(), emails = new Set<string>();
    for (const { result } of parsed) if (result.success) {
      const phone = normalizePhone(result.data.phone); if (phone) phones.add(phone);
      if (result.data.email) emails.add(result.data.email.toLowerCase());
    }
    const existing = phones.size || emails.size ? await this.db.client.customer.findMany({
      where: { organisationId, deletedAt: null, OR: [
        ...(phones.size ? [{ phoneNormalized: { in: [...phones] } }] : []),
        ...(emails.size ? [{ emailNormalized: { in: [...emails] } }] : []),
      ] }, select: { id: true, phoneNormalized: true, emailNormalized: true },
    }) : [];
    const existingByKey = new Map<string, string>();
    for (const customer of existing) {
      if (customer.phoneNormalized) existingByKey.set(`p:${customer.phoneNormalized}`, customer.id);
      if (customer.emailNormalized) existingByKey.set(`e:${customer.emailNormalized}`, customer.id);
    }

    const firstRowByKey = new Map<string, number>();
    const rows: ImportRowResult[] = [];
    const ready: Prisma.CustomerCreateManyInput[] = [];
    for (const { row, raw, result } of parsed) {
      const fullName = raw.fullName ?? "";
      if (!result.success) { rows.push({ row, status: "invalid", fullName, messages: [...new Set(result.error.issues.map((issue) => issue.message))] }); continue; }
      const data = result.data;
      const phoneNormalized = normalizePhone(data.phone);
      const email = data.email?.toLowerCase() ?? null;
      const keys = [phoneNormalized && `p:${phoneNormalized}`, email && `e:${email}`].filter((key): key is string => Boolean(key));
      const existingId = keys.map((key) => existingByKey.get(key)).find(Boolean);
      if (existingId) { rows.push({ row, status: "existing_customer", fullName, messages: ["Already in your customers (same phone or email)"], matchesCustomerId: existingId }); continue; }
      const earlier = keys.map((key) => firstRowByKey.get(key)).find((value) => value !== undefined);
      if (earlier !== undefined) { rows.push({ row, status: "duplicate_in_file", fullName, messages: [`Same phone or email as row ${earlier}`], matchesRow: earlier }); continue; }
      for (const key of keys) firstRowByKey.set(key, row);
      rows.push({ row, status: "ready", fullName, messages: [] });
      ready.push({ organisationId, fullName: data.fullName, phone: data.phone ?? null, phoneNormalized, email, emailNormalized: email, city: data.city ?? null, companyName: data.companyName || null, source: data.source ?? "CSV import", status: data.status ?? "PROSPECT" });
    }
    const summary = { total: rows.length, ready: ready.length, invalid: 0, duplicate_in_file: 0, existing_customer: 0 };
    for (const r of rows) if (r.status !== "ready") summary[r.status]++;
    return { summary, columns: Object.fromEntries([...columnFor].map(([field, column]) => [field, header[column]])), rows, ready };
  }

  /** Re-validates the same CSV (nothing is cached between steps) and creates the ready rows in one batch. */
  async commitImport(ctx: Ctx, input: unknown) {
    const preview = await this.previewImport(ctx.organisationId, input);
    if (!preview.ready.length) throw new BadRequestException("No rows are ready to import");
    const created = await this.db.client.$transaction(async (tx) => {
      await assertWithinLimit(tx, ctx.organisationId, "customers", preview.ready.length);
      const result = await tx.customer.createMany({ data: preview.ready });
      await this.audit.record(ctx, { action: "customer.imported", objectType: "Customer", metadata: { created: result.count, ...preview.summary } }, tx);
      return result.count;
    });
    return { created, summary: preview.summary };
  }

  /**
   * Starts a customer export. The audit entry is written first, before any row leaves the server,
   * so an export is on record even if the download is interrupted (which is recorded too).
   */
  async beginExport(ctx: Ctx) {
    const rows = await this.db.client.customer.count({ where: { organisationId: ctx.organisationId, deletedAt: null } });
    await this.audit.record(ctx, { action: "customer.exported", objectType: "Customer", metadata: { rows } });
    return this.exportCustomers(ctx);
  }

  /** Streams customers as CSV in pages of 1,000 so large directories never load into memory at once. */
  private async *exportCustomers(ctx: Ctx): AsyncGenerator<string> {
    let cursor: string | undefined, count = 0, finished = false;
    try {
    // Company is last, so tools that read the earlier columns by position keep working.
    yield csvRow(["Name", "Phone", "Email", "City", "Source", "Status", "Preferred channel", "Created", "Company"]);
    for (;;) {
      const page = await this.db.client.customer.findMany({
        where: { organisationId: ctx.organisationId, deletedAt: null }, orderBy: { id: "asc" }, take: 1000,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, fullName: true, phone: true, email: true, city: true, source: true, status: true, preferredChannel: true, createdAt: true, companyName: true },
      });
      for (const c of page) yield csvRow([c.fullName, c.phone, c.email, c.city, c.source, c.status, c.preferredChannel, c.createdAt, c.companyName]);
      count += page.length;
      if (page.length < 1000) break;
      cursor = page.at(-1)!.id;
    }
    finished = true;
    } finally {
      // The client went away (or the database failed) part-way: record how far it got.
      if (!finished) await this.audit.record(ctx, { action: "customer.export_interrupted", objectType: "Customer", metadata: { rowsSent: count } }).catch(() => undefined);
    }
  }

  /** Groups of customers linked by a shared phone or email (transitively: A~B by phone, B~C by email => {A,B,C}). */
  async listDuplicates(organisationId: string) {
    const [phoneGroups, emailGroups] = await Promise.all([
      this.db.client.customer.groupBy({ by: ["phoneNormalized"], where: { organisationId, deletedAt: null, phoneNormalized: { not: null } }, having: { phoneNormalized: { _count: { gt: 1 } } } }),
      this.db.client.customer.groupBy({ by: ["emailNormalized"], where: { organisationId, deletedAt: null, emailNormalized: { not: null } }, having: { emailNormalized: { _count: { gt: 1 } } } }),
    ]);
    if (!phoneGroups.length && !emailGroups.length) return [];
    const customers = await this.db.client.customer.findMany({
      where: { organisationId, deletedAt: null, OR: [
        { phoneNormalized: { in: phoneGroups.map((g) => g.phoneNormalized!) } },
        { emailNormalized: { in: emailGroups.map((g) => g.emailNormalized!) } },
      ] },
      select: { id: true, fullName: true, phone: true, phoneNormalized: true, email: true, emailNormalized: true, city: true, source: true, createdAt: true, _count: { select: { leads: { where: { deletedAt: null } } } } },
      orderBy: { createdAt: "asc" },
    });
    const sets = new DisjointSet();
    const firstByKey = new Map<string, string>();
    for (const c of customers) {
      sets.find(c.id);
      for (const key of [c.phoneNormalized && `p:${c.phoneNormalized}`, c.emailNormalized && `e:${c.emailNormalized}`]) {
        if (!key) continue;
        const first = firstByKey.get(key);
        if (first) sets.union(first, c.id); else firstByKey.set(key, c.id);
      }
    }
    const groups = new Map<string, typeof customers>();
    for (const c of customers) { const root = sets.find(c.id); groups.set(root, [...(groups.get(root) ?? []), c]); }
    return [...groups.values()].filter((g) => g.length > 1).map((members) => ({
      reason: [...new Set(members.flatMap((m) => members.some((o) => o.id !== m.id && o.phoneNormalized && o.phoneNormalized === m.phoneNormalized) ? ["phone"] : []).concat(
        members.flatMap((m) => members.some((o) => o.id !== m.id && o.emailNormalized && o.emailNormalized === m.emailNormalized) ? ["email"] : [])))],
      customers: members.map(({ phoneNormalized: _p, emailNormalized: _e, _count, ...rest }) => ({ ...rest, leadCount: _count.leads })),
    }));
  }

  /** Moves leads, tasks and tags onto the kept customer, fills its blank fields, soft-deletes the rest and links them to the kept one (consents stay where they were given). */
  async mergeCustomers(ctx: Ctx, input: unknown) {
    const { primaryId, duplicateIds } = parse(z.object({ primaryId: z.uuid(), duplicateIds: z.array(z.uuid()).min(1).max(20) }), input);
    if (duplicateIds.includes(primaryId)) throw new BadRequestException("The kept customer cannot also be merged away");
    const { organisationId } = ctx;
    return this.db.client.$transaction(async (tx) => {
      const all = await tx.customer.findMany({ where: { organisationId, deletedAt: null, id: { in: [primaryId, ...duplicateIds] } } });
      if (all.length !== duplicateIds.length + 1) throw new NotFoundException("One or more customers were not found");
      const primary = all.find((c) => c.id === primaryId)!;
      const others = all.filter((c) => c.id !== primaryId);
      const fill: Prisma.CustomerUpdateInput = {};
      for (const field of ["phone", "email", "city", "source", "preferredChannel"] as const) {
        if (primary[field] === null) { const donor = others.find((o) => o[field] !== null); if (donor) (fill as Record<string, unknown>)[field] = donor[field]; }
      }
      if (fill.phone !== undefined) fill.phoneNormalized = normalizePhone(fill.phone as string);
      if (fill.email !== undefined) fill.emailNormalized = (fill.email as string).toLowerCase();
      const where = { organisationId, customerId: { in: duplicateIds } };
      // Consent records are evidence and append-only: they stay with the customer who gave them.
      // The merged customers point at the kept one (mergedIntoId), and consent checks follow that link.
      const [leads, tasks, consents] = await Promise.all([
        tx.lead.updateMany({ where, data: { customerId: primaryId } }),
        tx.followUpTask.updateMany({ where, data: { customerId: primaryId } }),
        tx.consentRecord.count({ where }),
      ]);
      const tags = await tx.customerTag.findMany({ where });
      if (tags.length) {
        await tx.customerTag.createMany({ data: tags.map((t) => ({ organisationId, customerId: primaryId, tagId: t.tagId })), skipDuplicates: true });
        await tx.customerTag.deleteMany({ where });
      }
      if (Object.keys(fill).length) await tx.customer.update({ where: { id: primaryId }, data: fill });
      await tx.customer.updateMany({ where: { organisationId, id: { in: duplicateIds } }, data: { deletedAt: new Date(), mergedIntoId: primaryId } });
      // Customers merged earlier into one of these now count for the kept customer directly.
      await tx.customer.updateMany({ where: { organisationId, mergedIntoId: { in: duplicateIds } }, data: { mergedIntoId: primaryId } });
      await this.audit.record(ctx, { action: "customer.merged", objectType: "Customer", objectId: primaryId, metadata: { mergedIds: duplicateIds, leadsMoved: leads.count, tasksMoved: tasks.count, consentsLinked: consents, fieldsFilled: Object.keys(fill) } }, tx);
      return { primaryId, merged: duplicateIds.length, leadsMoved: leads.count, tasksMoved: tasks.count, consentsLinked: consents };
    });
  }

  async listAuditLogs(organisationId: string, query: Record<string, string | undefined>) {
    const filters = parse(z.object({
      action: z.string().max(100).optional(), exclude: z.string().min(1).max(100).optional(), objectType: z.string().max(80).optional(), actorUserId: z.uuid().optional(),
      cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(50),
    }), query);
    const rows = await this.db.client.auditLog.findMany({
      where: { organisationId,
        ...(filters.action ? { action: { startsWith: filters.action } } : {}),
        // Leaves out one action prefix, such as "auth." to hide sign-ins and other security events.
        ...(filters.exclude ? { NOT: { action: { startsWith: filters.exclude } } } : {}),
        ...(filters.objectType ? { objectType: filters.objectType } : {}),
        ...(filters.actorUserId ? { actorUserId: filters.actorUserId } : {}),
      },
      include: { actor: { select: { id: true, fullName: true, email: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: filters.limit + 1,
      ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
    });
    const data = rows.slice(0, filters.limit);
    return { data, nextCursor: rows.length > filters.limit ? data.at(-1)?.id ?? null : null };
  }
}
