import { markFirstContact } from "../crm/first-contact.js";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { cancelFeedback, scheduleFeedback } from "../feedback/feedback.js";
import type { AppointmentStatus, Prisma } from "@zyva/database";
import { AuditService, changedFields } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { ScheduleService } from "../core/schedule.service.js";
import { parse } from "../core/validation.js";
import { WebhooksService } from "../core/webhooks.service.js";

const hookPayload = (a: { id: string; customerId: string; leadId: string | null; title: string; startsAt: Date; endsAt: Date; status: string; assignedUserId: string | null }) =>
  ({ appointment: { id: a.id, customerId: a.customerId, leadId: a.leadId, title: a.title, startsAt: a.startsAt, endsAt: a.endsAt, status: a.status, assignedUserId: a.assignedUserId } });

const ACTIVE: AppointmentStatus[] = ["SCHEDULED", "CONFIRMED"];
const MINUTE = 60_000;

const CreateInput = z.object({
  customerId: z.uuid(), leadId: z.uuid().optional().nullable(), branchId: z.uuid().optional().nullable(), assignedUserId: z.uuid().optional().nullable(),
  title: z.string().trim().min(1).max(120),
  startsAt: z.coerce.date(), durationMinutes: z.coerce.number().int().min(5).max(12 * 60).default(30),
  reminderMinutesBefore: z.coerce.number().int().min(0).max(7 * 24 * 60).nullable().default(24 * 60),
  allowOverlap: z.boolean().default(false),
  /** Book even if the assignee's shifts do not cover this time. */
  allowOffShift: z.boolean().default(false),
});
const UpdateInput = z.object({
  title: z.string().trim().min(1).max(120).optional(), startsAt: z.coerce.date().optional(),
  durationMinutes: z.coerce.number().int().min(5).max(12 * 60).optional(), assignedUserId: z.uuid().nullable().optional(),
  status: z.enum(["SCHEDULED", "CONFIRMED", "COMPLETED", "NO_SHOW", "CANCELLED"]).optional(),
  allowOverlap: z.boolean().default(false),
  allowOffShift: z.boolean().default(false),
});

@Injectable()
export class AppointmentsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly webhooks: WebhooksService, private readonly schedule: ScheduleService) {}

  async list(organisationId: string, query: Record<string, string | undefined>) {
    const f = parse(z.object({
      from: z.coerce.date().optional(), to: z.coerce.date().optional(), status: z.enum(["SCHEDULED", "CONFIRMED", "COMPLETED", "NO_SHOW", "CANCELLED"]).optional(),
      assignedUserId: z.uuid().optional(), customerId: z.uuid().optional(), branchId: z.uuid().optional(),
    }), query);
    const from = f.from ?? new Date(Date.now() - 7 * 24 * 60 * MINUTE);
    const to = f.to ?? new Date(from.getTime() + 60 * 24 * 60 * MINUTE);
    if (to <= from) throw new BadRequestException("'to' must be after 'from'");
    const rows = await this.db.client.appointment.findMany({
      where: { organisationId, startsAt: { gte: from, lt: to },
        ...(f.status ? { status: f.status } : {}), ...(f.assignedUserId ? { assignedUserId: f.assignedUserId } : {}),
        ...(f.customerId ? { customerId: f.customerId } : {}), ...(f.branchId ? { branchId: f.branchId } : {}) },
      include: { customer: { select: { id: true, fullName: true, phone: true } }, assignedUser: { select: { id: true, fullName: true } }, branch: { select: { id: true, name: true } } },
      orderBy: [{ startsAt: "asc" }, { id: "asc" }], take: 1000,
    });
    // Flag active bookings that fall outside the assignee's shifts (people without shifts are never flagged).
    const assignees = [...new Set(rows.flatMap((r) => r.assignedUserId && ACTIVE.includes(r.status) ? [r.assignedUserId] : []))];
    const [shifts, timezone] = assignees.length ? await Promise.all([this.schedule.shiftsByUser(organisationId, assignees), this.schedule.timezone(organisationId)]) : [new Map(), ""];
    const branchZones = new Map<string, string>();
    for (const r of rows) if (r.branchId && !branchZones.has(r.branchId)) branchZones.set(r.branchId, await this.schedule.timezone(organisationId, r.branchId));
    return rows.map((r) => ({ ...r, offShift: Boolean(r.assignedUserId && ACTIVE.includes(r.status)
      && this.schedule.status(shifts.get(r.assignedUserId), r.startsAt, Math.round((r.endsAt.getTime() - r.startsAt.getTime()) / MINUTE), r.branchId, (r.branchId && branchZones.get(r.branchId)) || timezone) === "off") }));
  }

  /**
   * Who can take a booking: every active member with their category, whether their shifts cover
   * the time ("on" / "off" / "none" when they have no shifts) and whether they are already booked.
   */
  async availability(organisationId: string, query: Record<string, string | undefined>) {
    const q = parse(z.object({
      startsAt: z.coerce.date(), durationMinutes: z.coerce.number().int().min(5).max(12 * 60).default(30),
      branchId: z.uuid().optional(), excludeAppointmentId: z.uuid().optional(),
    }), query);
    const endsAt = new Date(q.startsAt.getTime() + q.durationMinutes * MINUTE);
    const members = await this.db.client.membership.findMany({
      where: { organisationId, status: "ACTIVE" }, orderBy: { createdAt: "asc" },
      select: { userId: true, user: { select: { fullName: true } }, teamCategory: { select: { id: true, name: true, color: true } } },
    });
    const userIds = members.map((m) => m.userId);
    const [status, busy] = await Promise.all([
      this.schedule.statusAt(organisationId, userIds, q.startsAt, q.durationMinutes, q.branchId),
      this.db.client.appointment.findMany({
        where: { organisationId, assignedUserId: { in: userIds }, status: { in: ACTIVE }, startsAt: { lt: endsAt }, endsAt: { gt: q.startsAt }, ...(q.excludeAppointmentId ? { id: { not: q.excludeAppointmentId } } : {}) },
        select: { assignedUserId: true },
      }),
    ]);
    const busyUsers = new Set(busy.map((b) => b.assignedUserId));
    return members.map((m) => ({ userId: m.userId, fullName: m.user.fullName, category: m.teamCategory, shift: status.get(m.userId) ?? "none", busy: busyUsers.has(m.userId) }));
  }

  async create(ctx: Ctx, input: unknown) {
    const { organisationId } = ctx;
    const data = parse(CreateInput, input);
    const endsAt = new Date(data.startsAt.getTime() + data.durationMinutes * MINUTE);
    const [customer] = await Promise.all([
      this.db.client.customer.findFirst({ where: { organisationId, id: data.customerId, deletedAt: null }, select: { id: true, fullName: true } }),
      data.leadId && this.assertExists("lead", { organisationId, id: data.leadId, deletedAt: null }, "Lead"),
      data.branchId && this.assertExists("branch", { organisationId, id: data.branchId, active: true }, "Branch"),
      data.assignedUserId && this.assertExists("membership", { organisationId, userId: data.assignedUserId, status: "ACTIVE" }, "Team member"),
    ]);
    if (!customer) throw new BadRequestException("Customer not found in this organisation");
    if (data.assignedUserId && !data.allowOverlap) await this.assertNoOverlap(organisationId, data.assignedUserId, data.startsAt, endsAt);
    if (data.assignedUserId && !data.allowOffShift) await this.assertOnShift(organisationId, data.assignedUserId, data.startsAt, data.durationMinutes, data.branchId ?? null);
    const created = await this.db.client.$transaction(async (tx) => {
      const appointment = await tx.appointment.create({ data: {
        organisationId, customerId: data.customerId, leadId: data.leadId ?? null, branchId: data.branchId ?? null, assignedUserId: data.assignedUserId ?? null,
        title: data.title, startsAt: data.startsAt, endsAt, reminderMinutesBefore: data.reminderMinutesBefore,
      } });
      const reminderTaskId = await this.syncReminder(tx, appointment, customer.fullName);
      await markFirstContact(tx, organisationId, appointment.leadId ? { leadId: appointment.leadId } : { customerId: appointment.customerId });
      await this.audit.record(ctx, { action: "appointment.created", objectType: "Appointment", objectId: appointment.id }, tx);
      const saved = reminderTaskId ? await tx.appointment.update({ where: { id: appointment.id }, data: { reminderTaskId } }) : appointment;
      await this.webhooks.emit(tx, organisationId, "appointment.created", hookPayload(saved));
      return saved;
    });
    return created;
  }

  async update(ctx: Ctx, id: string, input: unknown) {
    const { organisationId } = ctx;
    if (!z.uuid().safeParse(id).success) throw new NotFoundException();
    const data = parse(UpdateInput, input);
    const current = await this.db.client.appointment.findFirst({ where: { organisationId, id }, include: { customer: { select: { fullName: true } } } });
    if (!current) throw new NotFoundException();
    if (data.assignedUserId) await this.assertExists("membership", { organisationId, userId: data.assignedUserId, status: "ACTIVE" }, "Team member");
    const startsAt = data.startsAt ?? current.startsAt;
    const duration = data.durationMinutes ?? Math.round((current.endsAt.getTime() - current.startsAt.getTime()) / MINUTE);
    const endsAt = new Date(startsAt.getTime() + duration * MINUTE);
    const assignee = data.assignedUserId === undefined ? current.assignedUserId : data.assignedUserId;
    const status = data.status ?? current.status;
    const timingChanged = data.startsAt !== undefined || data.durationMinutes !== undefined || data.assignedUserId !== undefined;
    if (assignee && ACTIVE.includes(status) && timingChanged && !data.allowOverlap) await this.assertNoOverlap(organisationId, assignee, startsAt, endsAt, id);
    if (assignee && ACTIVE.includes(status) && timingChanged && !data.allowOffShift) await this.assertOnShift(organisationId, assignee, startsAt, duration, current.branchId);

    const result = await this.db.client.$transaction(async (tx) => {
      let updated = await tx.appointment.update({ where: { id }, data: {
        ...(data.title ? { title: data.title } : {}), startsAt, endsAt, assignedUserId: assignee, status,
        ...(data.status && data.status !== current.status ? { statusChangedAt: new Date() } : {}),
      } });
      const reminderTaskId = await this.syncReminder(tx, updated, current.customer.fullName);
      if (reminderTaskId !== updated.reminderTaskId) updated = await tx.appointment.update({ where: { id }, data: { reminderTaskId } });
      if (data.status === "COMPLETED" && current.status !== "COMPLETED") await scheduleFeedback(tx, organisationId, "APPOINTMENT_COMPLETED", current.customerId, { appointmentId: id });
      if (current.status === "COMPLETED" && data.status && data.status !== "COMPLETED") await cancelFeedback(tx, organisationId, { appointmentId: id }, "The appointment is no longer completed");
      // A no-show gets a follow-up task so the team re-engages the customer.
      if (data.status === "NO_SHOW" && current.status !== "NO_SHOW") {
        await tx.followUpTask.create({ data: {
          organisationId, customerId: current.customerId, leadId: current.leadId, branchId: current.branchId, assignedUserId: assignee,
          title: `Missed appointment: call ${current.customer.fullName} to rebook`, dueAt: new Date(Date.now() + 24 * 60 * MINUTE),
        } });
      }
      await this.audit.record(ctx, { action: data.status && data.status !== current.status ? `appointment.${data.status.toLowerCase()}` : "appointment.updated", objectType: "Appointment", objectId: id, metadata: { fields: changedFields({ ...data, allowOverlap: undefined, allowOffShift: undefined }) } }, tx);
      await this.webhooks.emit(tx, organisationId, "appointment.updated", hookPayload(updated));
      return updated;
    });
    return result;
  }

  /**
   * Interval overlap: two bookings [s1,e1) and [s2,e2) clash when s1 < e2 and s2 < e1.
   * One indexed range query on (organisationId, assignedUserId, startsAt).
   */
  private async assertNoOverlap(organisationId: string, assignedUserId: string, startsAt: Date, endsAt: Date, excludeId?: string) {
    const clash = await this.db.client.appointment.findFirst({
      where: { organisationId, assignedUserId, status: { in: ACTIVE }, startsAt: { lt: endsAt }, endsAt: { gt: startsAt }, ...(excludeId ? { id: { not: excludeId } } : {}) },
      include: { customer: { select: { fullName: true } } }, orderBy: { startsAt: "asc" },
    });
    if (clash) {
      const time = clash.startsAt.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
      throw new ConflictException({ code: "APPOINTMENT_OVERLAP", message: `This person already has an appointment at ${time} with ${clash.customer.fullName}. Choose another time, or book anyway.`, conflictId: clash.id });
    }
  }

  /** Refuses a booking outside the assignee's shifts (unless overridden). People with no shifts are not checked. */
  private async assertOnShift(organisationId: string, userId: string, startsAt: Date, durationMinutes: number, branchId: string | null) {
    const [shifts, timezone] = await Promise.all([this.schedule.shiftsByUser(organisationId, [userId]), this.schedule.timezone(organisationId, branchId)]);
    const mine = shifts.get(userId);
    if (this.schedule.status(mine, startsAt, durationMinutes, branchId, timezone) !== "off") return;
    const member = await this.db.client.user.findUnique({ where: { id: userId }, select: { fullName: true } });
    throw new ConflictException({ code: "APPOINTMENT_OFF_SHIFT", message: `${member?.fullName ?? "This person"} is not on shift at that time (${this.schedule.describe(mine)}). Choose another time or person, or book anyway.` });
  }

  /**
   * Keeps one reminder follow-up task in step with the appointment: created/re-timed while the
   * appointment is active and the reminder time is in the future; cancelled otherwise.
   */
  private async syncReminder(tx: Prisma.TransactionClient, a: { id: string; organisationId: string; customerId: string; leadId: string | null; branchId: string | null; assignedUserId: string | null; startsAt: Date; status: AppointmentStatus; reminderMinutesBefore: number | null; reminderTaskId: string | null; title: string }, customerName: string) {
    const dueAt = a.reminderMinutesBefore === null ? null : new Date(a.startsAt.getTime() - a.reminderMinutesBefore * MINUTE);
    const wanted = ACTIVE.includes(a.status) && dueAt !== null && dueAt.getTime() > Date.now();
    const when = a.startsAt.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
    const title = `Remind ${customerName} about ${a.title} (${when})`.slice(0, 180);
    if (a.reminderTaskId) {
      const task = await tx.followUpTask.findFirst({ where: { organisationId: a.organisationId, id: a.reminderTaskId } });
      if (task && task.status === "OPEN") {
        if (wanted) { await tx.followUpTask.update({ where: { id: task.id }, data: { dueAt: dueAt!, title, assignedUserId: a.assignedUserId } }); return task.id; }
        await tx.followUpTask.update({ where: { id: task.id }, data: { status: "CANCELLED" } });
        return null;
      }
      if (task && !wanted) return task.id;
    }
    if (!wanted) return null;
    const task = await tx.followUpTask.create({ data: { organisationId: a.organisationId, customerId: a.customerId, leadId: a.leadId, branchId: a.branchId, assignedUserId: a.assignedUserId, title, dueAt: dueAt! } });
    return task.id;
  }

  private async assertExists(model: "lead" | "branch" | "membership", where: Record<string, unknown>, label: string) {
    const delegate = this.db.client[model] as unknown as { findFirst(args: { where: Record<string, unknown>; select: { id: true } }): Promise<{ id: string } | null> };
    if (!await delegate.findFirst({ where, select: { id: true } })) throw new BadRequestException(`${label} not found in this organisation`);
  }
}
