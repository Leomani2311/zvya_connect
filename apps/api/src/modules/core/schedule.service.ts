import { Injectable } from "@nestjs/common";
import { DatabaseService } from "./database.service.js";

export type ShiftWindow = { name: string; startTime: string; endTime: string; days: number[]; branchId: string | null; timezone: string | null };
/** "on": a shift covers the time. "off": the person has shifts, but none covers it. "none": no shifts, so no schedule to check. */
export type ShiftStatus = "on" | "off" | "none";

const DAY_MINUTES = 24 * 60;
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Weekday (0 = Sunday) and minute of the day of an instant, in a timezone. */
export function localTime(at: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "0";
  return { day: WEEKDAYS[get("weekday")] ?? 0, minute: Number(get("hour")) * 60 + Number(get("minute")) };
}

/**
 * Whether a shift covers the whole of [at, at + durationMinutes). A shift whose end is not after
 * its start runs past midnight; it then also covers the early hours of the day after a listed day.
 */
export function shiftCovers(shift: ShiftWindow, at: Date, durationMinutes: number, timezone: string) {
  const { day, minute } = localTime(at, timezone);
  const start = toMinutes(shift.startTime), end = toMinutes(shift.endTime), finish = minute + durationMinutes;
  if (end > start) return shift.days.includes(day) && minute >= start && finish <= end;
  const tonight = shift.days.includes(day) && minute >= start && finish <= DAY_MINUTES + end;
  const lastNight = shift.days.includes((day + 6) % 7) && finish <= end;
  return tonight || lastNight;
}

/** Working-hours checks for appointments and automatic assignment. Members without shifts are never blocked. */
@Injectable()
export class ScheduleService {
  constructor(private readonly db: DatabaseService) {}

  /** Active shifts per user, for the given users (or every member when omitted). */
  async shiftsByUser(organisationId: string, userIds?: string[]) {
    const assignments = await this.db.client.shiftAssignment.findMany({
      where: { organisationId, shift: { active: true }, membership: { status: "ACTIVE", ...(userIds ? { userId: { in: userIds } } : {}) } },
      select: { membership: { select: { userId: true } }, shift: { select: { name: true, startTime: true, endTime: true, days: true, branchId: true, branch: { select: { timezone: true } } } } },
    });
    const byUser = new Map<string, ShiftWindow[]>();
    for (const { membership, shift } of assignments) {
      const list = byUser.get(membership.userId) ?? [];
      list.push({ name: shift.name, startTime: shift.startTime, endTime: shift.endTime, days: shift.days, branchId: shift.branchId, timezone: shift.branch?.timezone ?? null });
      byUser.set(membership.userId, list);
    }
    return byUser;
  }

  /**
   * Shift status of each user for a booking. A shift tied to a branch only counts for bookings at
   * that branch (or with no branch). Times use the shift's branch timezone, else the booking's
   * branch timezone, else the organisation's.
   */
  async statusAt(organisationId: string, userIds: string[], at: Date, durationMinutes: number, branchId?: string | null) {
    const [byUser, timezone] = await Promise.all([this.shiftsByUser(organisationId, userIds), this.timezone(organisationId, branchId)]);
    return new Map(userIds.map((userId) => [userId, this.status(byUser.get(userId), at, durationMinutes, branchId ?? null, timezone)] as const));
  }

  status(shifts: ShiftWindow[] | undefined, at: Date, durationMinutes: number, branchId: string | null, timezone: string): ShiftStatus {
    if (!shifts?.length) return "none";
    const relevant = shifts.filter((s) => !s.branchId || !branchId || s.branchId === branchId);
    return relevant.some((s) => shiftCovers(s, at, durationMinutes, s.timezone ?? timezone)) ? "on" : "off";
  }

  /** The timezone for a branch, falling back to the organisation's. */
  async timezone(organisationId: string, branchId?: string | null) {
    const [organisation, branch] = await Promise.all([
      this.db.client.organisation.findFirst({ where: { id: organisationId }, select: { timezone: true } }),
      branchId ? this.db.client.branch.findFirst({ where: { organisationId, id: branchId }, select: { timezone: true } }) : null,
    ]);
    return branch?.timezone || organisation?.timezone || "Asia/Kolkata";
  }

  /** "Morning 09:00–13:00, Evening 16:00–20:00", for messages. */
  describe(shifts: ShiftWindow[] | undefined) {
    return (shifts ?? []).map((s) => `${s.name} ${s.startTime}–${s.endTime}`).join(", ");
  }
}
