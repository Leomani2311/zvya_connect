import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { DatabaseService } from "../core/database.service.js";
import { parse } from "../core/validation.js";
import { csvRow } from "../data/csv.js";
import { ENTITLEMENTS, ENTITLEMENT_KEYS, isLimitKey, LIMIT_ENTRIES, type LimitKey } from "../core/entitlement-registry.js";
import { entitlementsFor } from "../core/entitlements.js";
import { recordPlatformAudit } from "./platform-audit.js";
import { PlatformService, TENANT_ROW, tenantWhere, type Admin } from "./platform.service.js";

const EXPORT_LIMIT = 5000;
const BULK_LIMIT = 50;
const assertId = (id: string) => { if (!z.uuid().safeParse(id).success) throw new NotFoundException(); };

const NoteInput = z.object({
  body: z.string().trim().min(1, "Write the note").max(2000),
  pinned: z.boolean().default(false),
});
const NoteUpdate = z.object({ pinned: z.boolean() });
const Bulk = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["suspend", "reactivate"]), organisationIds: z.array(z.uuid()).min(1).max(BULK_LIMIT), reason: z.string().trim().min(5, "Give a reason (at least 5 characters)").max(500) }),
  z.object({ action: z.literal("assign_support"), organisationIds: z.array(z.uuid()).min(1).max(BULK_LIMIT), supportOwnerUserId: z.uuid().nullable(), reason: z.string().trim().max(500).optional() }),
]);

const YEAR_MS = 365 * 86_400_000;
const LimitOverrideInput = z.object({
  limitKey: z.string().refine((key): key is LimitKey => isLimitKey(key) && LIMIT_ENTRIES[key].enforced, "Choose a limit the server enforces (team members or customers)"),
  extra: z.number().int().min(1).max(1_000_000),
  reason: z.string().trim().min(5, "Give a reason (at least 5 characters)").max(500),
  /** Null or left out: until revoked. At most 5 years ahead. */
  expiresAt: z.coerce.date().nullable().optional()
    .refine((d) => !d || d.getTime() > Date.now(), "The end date must be in the future")
    .refine((d) => !d || d.getTime() < Date.now() + 5 * YEAR_MS, "The end date must be within 5 years"),
});
const RevokeInput = z.object({ reason: z.string().trim().min(5, "Give a reason (at least 5 characters)").max(500) });

/** Work on organisations beyond their own record: notes, the support timeline, export, bulk actions. */
@Injectable()
export class PlatformOrganisationsService {
  constructor(private readonly db: DatabaseService, private readonly platform: PlatformService) {}

  // ---------- Internal notes (never shown to the organisation) ----------

  async addNote(actor: Admin, organisationId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    const data = parse(NoteInput, input);
    return this.db.client.$transaction(async (tx) => {
      const note = await tx.organisationNote.create({ data: { organisationId, authorUserId: actor.userId, body: data.body, pinned: data.pinned } });
      // The note's text stays out of the audit log: only that it exists.
      await recordPlatformAudit(actor, { action: "platform.organisation_note_added", targetType: "OrganisationNote", targetId: note.id, tenantId: organisationId, metadata: { length: data.body.length, pinned: data.pinned } }, tx);
      return note;
    });
  }

  async updateNote(actor: Admin, organisationId: string, noteId: string, input: unknown) {
    const note = await this.note(actor, organisationId, noteId);
    if (note.authorUserId !== actor.userId && !actor.superAdmin && !actor.permissions.includes("tenants.manage")) throw new ForbiddenException("Only the author or an admin who manages organisations can pin notes");
    const data = parse(NoteUpdate, input);
    return this.db.client.$transaction(async (tx) => {
      const updated = await tx.organisationNote.update({ where: { id: noteId }, data: { pinned: data.pinned } });
      await recordPlatformAudit(actor, { action: data.pinned ? "platform.organisation_note_pinned" : "platform.organisation_note_unpinned", targetType: "OrganisationNote", targetId: noteId, tenantId: organisationId }, tx);
      return updated;
    });
  }

  async deleteNote(actor: Admin, organisationId: string, noteId: string) {
    const note = await this.note(actor, organisationId, noteId);
    if (note.authorUserId !== actor.userId && !actor.superAdmin) throw new ForbiddenException("Only the author or a super admin can delete a note");
    await this.db.client.$transaction(async (tx) => {
      await tx.organisationNote.delete({ where: { id: noteId } });
      await recordPlatformAudit(actor, { action: "platform.organisation_note_deleted", targetType: "OrganisationNote", targetId: noteId, tenantId: organisationId, metadata: { authorUserId: note.authorUserId } }, tx);
    });
  }

  // ---------- Support timeline ----------

  /**
   * One list, newest first, of what the admin team did with this organisation: everything in the
   * platform audit log for it (status changes, plan and feature changes, support access) and
   * internal notes.
   */
  async timeline(actor: Admin, organisationId: string, query: Record<string, string | undefined>) {
    await this.inScope(actor, organisationId);
    const before = query.before ? new Date(query.before) : undefined;
    const at = before && !Number.isNaN(before.getTime()) ? { lt: before } : undefined;
    const take = 40;
    const [audit, notes] = await Promise.all([
      this.db.client.platformAuditLog.findMany({ where: { tenantId: organisationId, ...(at ? { createdAt: at } : {}), action: { notIn: ["platform.organisation_note_added", "platform.organisation_note_deleted", "platform.organisation_note_pinned", "platform.organisation_note_unpinned"] } }, orderBy: { createdAt: "desc" }, take }),
      this.db.client.organisationNote.findMany({ where: { organisationId, ...(at ? { createdAt: at } : {}) }, orderBy: { createdAt: "desc" }, take }),
    ]);
    const people = await this.platform.namesOf([...audit.map((a) => a.actorUserId), ...notes.map((n) => n.authorUserId)]);
    const items = [
      ...audit.map((a) => ({ id: a.id, kind: "event" as const, action: a.action, at: a.createdAt, actor: a.actorUserId ? people.get(a.actorUserId) ?? null : null, metadata: a.metadata })),
      ...notes.map((n) => ({ id: n.id, kind: "note" as const, action: "note", at: n.createdAt, actor: n.authorUserId ? people.get(n.authorUserId) ?? null : null, body: n.body, pinned: n.pinned })),
    ].sort((x, y) => y.at.getTime() - x.at.getTime()).slice(0, take);
    return { data: items, nextBefore: items.length === take ? items[items.length - 1]!.at.toISOString() : null };
  }

  // ---------- Export ----------

  /** The filtered organisation list as CSV (at most 5,000 rows), recorded in the platform audit. */
  async exportCsv(actor: Admin, query: Record<string, string | undefined>) {
    if (!actor.permissions.includes("tenants.view")) throw new ForbiddenException("Exporting organisations also needs permission to view them");
    const { filters, where, orderBy } = tenantWhere(actor, query);
    const rows = await this.db.client.organisation.findMany({ where, orderBy, take: EXPORT_LIMIT + 1, select: TENANT_ROW });
    if (rows.length > EXPORT_LIMIT) throw new BadRequestException(`More than ${EXPORT_LIMIT.toLocaleString("en-IN")} organisations match. Narrow the filters and export again.`);
    await recordPlatformAudit(actor, { action: "platform.organisations_exported", targetType: "Organisation", metadata: { rows: rows.length, filters: JSON.parse(JSON.stringify(filters)) } });
    const header = csvRow(["id", "name", "status", "industry", "plan", "list_price_monthly_inr", "members", "customers", "owner_name", "owner_email", "support_owner", "created_at"]);
    return header + rows.map((o) => csvRow([
      o.id, o.name, o.status, o.industry ?? "", o.plan?.name ?? "", o.plan ? (o.plan.priceMonthlyPaise / 100).toFixed(2) : "",
      o._count.memberships, o._count.customers, o.memberships[0]?.user.fullName ?? "", o.memberships[0]?.user.email ?? "",
      o.supportOwner?.fullName ?? "", o.createdAt.toISOString(),
    ])).join("");
  }

  // ---------- Bulk actions ----------

  /**
   * Suspends, reactivates or assigns a support owner for up to 50 organisations. Each one goes
   * through the same checks, history and audit as a single change; one failing does not stop
   * the rest. Organisations already in the asked-for state are skipped.
   */
  async bulk(actor: Admin, input: unknown) {
    const data = parse(Bulk, input);
    const ids = [...new Set(data.organisationIds)];
    const results: Array<{ id: string; outcome: "done" | "skipped" | "failed"; message?: string }> = [];
    for (const id of ids) {
      try {
        const current = actor.organisationIds && !actor.organisationIds.includes(id) ? null
          : await this.db.client.organisation.findUnique({ where: { id }, select: { status: true, supportOwnerUserId: true } });
        if (!current) { results.push({ id, outcome: "failed", message: "Not found" }); continue; }
        if (data.action === "assign_support") {
          if (current.supportOwnerUserId === data.supportOwnerUserId) { results.push({ id, outcome: "skipped", message: "Already assigned" }); continue; }
          await this.platform.updateTenant(actor, id, { supportOwnerUserId: data.supportOwnerUserId, ...(data.reason ? { reason: data.reason } : {}) });
        } else {
          const target = data.action === "suspend" ? "SUSPENDED" : "ACTIVE";
          if (current.status === target) { results.push({ id, outcome: "skipped", message: `Already ${target.toLowerCase()}` }); continue; }
          if (current.status === "DELETED") { results.push({ id, outcome: "failed", message: "Deleted" }); continue; }
          await this.platform.updateTenant(actor, id, { status: target, reason: data.reason });
        }
        results.push({ id, outcome: "done" });
      } catch (error) {
        results.push({ id, outcome: "failed", message: error instanceof Error ? error.message : "Failed" });
      }
    }
    const summary = { done: results.filter((r) => r.outcome === "done").length, skipped: results.filter((r) => r.outcome === "skipped").length, failed: results.filter((r) => r.outcome === "failed").length };
    await recordPlatformAudit(actor, { action: "platform.organisations_bulk_action", targetType: "Organisation", metadata: { action: data.action, requested: ids.length, ...summary, ...("reason" in data && data.reason ? { reason: data.reason } : {}) } });
    return { ...summary, results };
  }

  // ---------- Entitlements ----------

  /** The entitlement registry, for the admin console (no prices: those belong to the catalogue). */
  registry() {
    return { data: ENTITLEMENT_KEYS.map((key) => ({ key, ...ENTITLEMENTS[key] })) };
  }

  /** Grants extra capacity on top of the plan, with a reason and an optional end date. */
  async addLimitOverride(actor: Admin, organisationId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    const data = parse(LimitOverrideInput, input);
    const organisation = await this.db.client.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { status: true } });
    if (organisation.status === "DELETED") throw new BadRequestException("This organisation has been deleted");
    const before = (await entitlementsFor(organisationId))!.limits[data.limitKey as LimitKey];
    const override = await this.db.client.$transaction(async (tx) => {
      const created = await tx.organisationLimitOverride.create({ data: {
        organisationId, limitKey: data.limitKey, extra: data.extra, reason: data.reason, expiresAt: data.expiresAt ?? null, createdByUserId: actor.userId,
      } });
      await recordPlatformAudit(actor, { action: "platform.limit_override_added", targetType: "OrganisationLimitOverride", targetId: created.id, tenantId: organisationId, metadata: {
        limitKey: data.limitKey, extra: data.extra, expiresAt: data.expiresAt?.toISOString() ?? null, reason: data.reason, maxBefore: before.max,
      } }, tx);
      return created;
    });
    return { override, entitlements: await entitlementsFor(organisationId) };
  }

  /** Ends an override now. The row stays, with who revoked it and why. */
  async revokeLimitOverride(actor: Admin, organisationId: string, overrideId: string, input: unknown) {
    await this.inScope(actor, organisationId);
    assertId(overrideId);
    const data = parse(RevokeInput, input);
    const override = await this.db.client.organisationLimitOverride.findFirst({ where: { id: overrideId, organisationId } });
    if (!override) throw new NotFoundException();
    if (override.revokedAt) throw new BadRequestException("This override has already been revoked");
    await this.db.client.$transaction(async (tx) => {
      // Guarded update: two admins revoking at once cannot both succeed.
      const updated = await tx.organisationLimitOverride.updateMany({ where: { id: overrideId, revokedAt: null }, data: { revokedAt: new Date(), revokedByUserId: actor.userId, revokeReason: data.reason } });
      if (!updated.count) throw new BadRequestException("This override has already been revoked");
      await recordPlatformAudit(actor, { action: "platform.limit_override_revoked", targetType: "OrganisationLimitOverride", targetId: overrideId, tenantId: organisationId, metadata: {
        limitKey: override.limitKey, extra: override.extra, reason: data.reason,
      } }, tx);
    });
    return { entitlements: await entitlementsFor(organisationId) };
  }

  private async inScope(actor: Admin, organisationId: string) {
    assertId(organisationId);
    if (actor.organisationIds && !actor.organisationIds.includes(organisationId)) throw new NotFoundException();
    const exists = await this.db.client.organisation.count({ where: { id: organisationId } });
    if (!exists) throw new NotFoundException();
  }

  private async note(actor: Admin, organisationId: string, noteId: string) {
    await this.inScope(actor, organisationId);
    assertId(noteId);
    const note = await this.db.client.organisationNote.findFirst({ where: { id: noteId, organisationId } });
    if (!note) throw new NotFoundException();
    return note;
  }
}
