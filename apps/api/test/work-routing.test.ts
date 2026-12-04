// Team categories and shifts applied to work: lead teams, team round-robin (optionally on-shift only),
// appointment shift checks and availability.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { prisma } from "@zyva/database";
import { createApp } from "../src/app.js";
import { localTime, shiftCovers, type ShiftWindow } from "../src/modules/core/schedule.service.js";
import { cleanupTenants, createMember, createTenant, type Tenant } from "./fixtures.js";

let app: INestApplication;
let baseUrl: string;
let a: Tenant;
let b: Tenant;
let stageId: string;
let customerId: string;

type Result = { status: number; body: any; text: string };
async function call(who: { cookie: string }, method: string, path: string, body?: unknown): Promise<Result> {
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers: { cookie: who.cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: response.status, body: parsed, text };
}
const org = (tenant: Tenant, path = "") => `/organisations/${tenant.organisationId}${path}`;
function ok(result: Result, what: string) {
  assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
  return result.body;
}
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
/** Tomorrow at HH:MM in India (the test organisations' timezone), as an ISO instant. */
function tomorrowIst(hhmm: string) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 86_400_000));
  return new Date(`${day}T${hhmm}:00+05:30`).toISOString();
}
const hhmm = (minutes: number) => `${String(Math.floor(((minutes % 1440) + 1440) % 1440 / 60)).padStart(2, "0")}:${String(((minutes % 60) + 60) % 60).padStart(2, "0")}`;
async function memberIn(tenant: Tenant, categoryId: string) {
  const member = await createMember(tenant, "SUPPORT_EXECUTIVE");
  ok(await call(tenant, "PATCH", org(tenant, `/team/members/${member.membershipId}`), { teamCategoryId: categoryId }), "join category");
  return member;
}

before(async () => {
  [a, b] = await Promise.all([createTenant("Alpha"), createTenant("Beta")]);
  process.env.NODE_ENV = "development";
  delete process.env.EMAIL_FROM;
  app = await createApp({ logger: ["error"], abortOnError: false });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  stageId = ok(await call(a, "GET", org(a, "/stages")), "stages")[0].id;
  customerId = ok(await call(a, "POST", org(a, "/customers"), { fullName: "Routing Patient", phone: "+91 90000 11111" }), "customer").id;
});

after(async () => {
  await app?.close();
  await cleanupTenants();
  await prisma.$disconnect();
});

describe("shift coverage", () => {
  const day: ShiftWindow = { name: "Day", startTime: "09:00", endTime: "13:00", days: [1], branchId: null, timezone: null };
  const night: ShiftWindow = { name: "Night", startTime: "22:00", endTime: "06:00", days: [1], branchId: null, timezone: null };
  const at = (iso: string) => new Date(iso);
  test("a day shift covers bookings that fit inside it on its days", () => {
    assert.equal(shiftCovers(day, at("2026-12-07T10:00:00+05:30"), 30, "Asia/Kolkata"), true); // Monday
    assert.equal(shiftCovers(day, at("2026-12-07T12:45:00+05:30"), 30, "Asia/Kolkata"), false, "runs past the end");
    assert.equal(shiftCovers(day, at("2026-12-08T10:00:00+05:30"), 30, "Asia/Kolkata"), false, "Tuesday is not a shift day");
  });
  test("a night shift runs past midnight into the next day", () => {
    assert.equal(shiftCovers(night, at("2026-12-07T23:00:00+05:30"), 60, "Asia/Kolkata"), true);
    assert.equal(shiftCovers(night, at("2026-12-08T02:00:00+05:30"), 30, "Asia/Kolkata"), true, "early Tuesday belongs to Monday night");
    assert.equal(shiftCovers(night, at("2026-12-07T02:00:00+05:30"), 30, "Asia/Kolkata"), false, "early Monday belongs to Sunday night");
  });
  test("times are read in the given timezone", () => {
    assert.deepEqual(localTime(at("2026-12-07T04:30:00Z"), "Asia/Kolkata"), { day: 1, minute: 10 * 60 });
  });
});

describe("lead teams", () => {
  test("a lead can belong to a team and the list filters by it", async () => {
    const team = ok(await call(a, "POST", org(a, "/team/categories"), { name: "Tele-callers" }), "category");
    const lead = ok(await call(a, "POST", org(a, "/leads"), { customerId, stageId, source: "Walk-in", teamCategoryId: team.id }), "lead");
    assert.equal(lead.teamCategoryId, team.id);
    const inTeam = ok(await call(a, "GET", org(a, `/leads?teamCategoryId=${team.id}`)), "filter").data;
    assert.deepEqual(inTeam.map((l: any) => l.id), [lead.id]);
    assert.equal(inTeam[0].teamCategory.name, "Tele-callers");
    assert.ok(!ok(await call(a, "GET", org(a, "/leads?teamCategoryId=none")), "no team").data.some((l: any) => l.id === lead.id));
    const moved = ok(await call(a, "PATCH", org(a, `/leads/${lead.id}`), { teamCategoryId: null }), "clear team");
    assert.equal(moved.teamCategoryId, null);

    const overview = ok(await call(a, "GET", org(a, "/team")), "overview");
    assert.equal(typeof overview.categories.find((c: any) => c.id === team.id).openLeadCount, "number");
    assert.equal((await call(b, "POST", org(b, "/leads"), { customerId, stageId, source: "Walk-in", teamCategoryId: team.id })).status, 400, "another organisation's category");
  });

  test("round-robin through a team gives leads to its members in turn and sets the team", async () => {
    const team = ok(await call(a, "POST", org(a, "/team/categories"), { name: "Sales desk" }), "category");
    const [first, second] = [await memberIn(a, team.id), await memberIn(a, team.id)];
    const rule = ok(await call(a, "POST", org(a, "/automations"), { name: "Sales desk rotation", trigger: "LEAD_CREATED", conditions: { sources: ["Sales test"] }, actions: [{ type: "ASSIGN_ROUND_ROBIN", teamCategoryId: team.id }] }), "rule");
    const owners = [];
    for (let i = 0; i < 4; i++) owners.push(ok(await call(a, "POST", org(a, "/leads"), { customerId, stageId, source: "Sales test" }), "lead"));
    assert.deepEqual(owners.map((l) => l.assignedUserId), [first.userId, second.userId, first.userId, second.userId]);
    assert.ok(owners.every((l) => l.teamCategoryId === team.id));

    assert.equal((await call(a, "DELETE", org(a, `/team/categories/${team.id}`))).status, 409, "category used by a rule");
    ok(await call(a, "DELETE", org(a, `/automations/${rule.id}`)), "remove rule");
  });

  test("on-shift-only skips people whose shifts do not cover now", async () => {
    const team = ok(await call(a, "POST", org(a, "/team/categories"), { name: "Night desk" }), "category");
    const [offShift, noSchedule] = [await memberIn(a, team.id), await memberIn(a, team.id)];
    // A one-hour shift six hours from now, every day: never covers the current time.
    const now = new Date(); const nowMinutes = localTime(now, "Asia/Kolkata").minute;
    const shift = ok(await call(a, "POST", org(a, "/team/shifts"), { name: "Later", startTime: hhmm(nowMinutes + 360), endTime: hhmm(nowMinutes + 420), days: ALL_DAYS }), "shift");
    ok(await call(a, "PATCH", org(a, `/team/members/${offShift.membershipId}`), { shiftIds: [shift.id] }), "assign shift");
    const rule = ok(await call(a, "POST", org(a, "/automations"), { name: "Night rotation", trigger: "LEAD_CREATED", conditions: { sources: ["Shift test"] }, actions: [{ type: "ASSIGN_ROUND_ROBIN", teamCategoryId: team.id, onShiftOnly: true }] }), "rule");
    for (let i = 0; i < 3; i++) {
      assert.equal(ok(await call(a, "POST", org(a, "/leads"), { customerId, stageId, source: "Shift test" }), "lead").assignedUserId, noSchedule.userId);
    }
    ok(await call(a, "DELETE", org(a, `/automations/${rule.id}`)), "remove rule");
  });

  test("a rule can put leads in a team", async () => {
    const team = ok(await call(a, "POST", org(a, "/team/categories"), { name: "Website team" }), "category");
    const rule = ok(await call(a, "POST", org(a, "/automations"), { name: "Website leads", trigger: "LEAD_CREATED", conditions: { sources: ["Team rule test"] }, actions: [{ type: "SET_TEAM_CATEGORY", teamCategoryId: team.id }] }), "rule");
    assert.equal(ok(await call(a, "POST", org(a, "/leads"), { customerId, stageId, source: "Team rule test" }), "lead").teamCategoryId, team.id);
    ok(await call(a, "DELETE", org(a, `/automations/${rule.id}`)), "remove rule");
    assert.equal((await call(a, "POST", org(a, "/automations"), { name: "Empty", trigger: "LEAD_CREATED", actions: [{ type: "ASSIGN_ROUND_ROBIN" }] })).status, 400, "needs people or a team");
  });
});

describe("appointments and shifts", () => {
  test("bookings outside someone's shifts need confirming; people without shifts are not checked", async () => {
    const doctor = await createMember(a, "SUPPORT_EXECUTIVE");
    const shift = ok(await call(a, "POST", org(a, "/team/shifts"), { name: "OPD morning", startTime: "09:00", endTime: "13:00", days: ALL_DAYS }), "shift");
    ok(await call(a, "PATCH", org(a, `/team/members/${doctor.membershipId}`), { shiftIds: [shift.id] }), "assign");
    const booking = { customerId, title: "Consultation", durationMinutes: 30, assignedUserId: doctor.userId };

    const morning = ok(await call(a, "POST", org(a, "/appointments"), { ...booking, startsAt: tomorrowIst("10:00") }), "inside shift");
    const evening = await call(a, "POST", org(a, "/appointments"), { ...booking, startsAt: tomorrowIst("16:00") });
    assert.equal(evening.status, 409);
    assert.equal(evening.body.code, "APPOINTMENT_OFF_SHIFT");
    assert.match(evening.body.message, /OPD morning 09:00–13:00/);
    const forced = ok(await call(a, "POST", org(a, "/appointments"), { ...booking, startsAt: tomorrowIst("16:00"), allowOffShift: true }), "book anyway");
    assert.equal((await call(a, "PATCH", org(a, `/appointments/${morning.id}`), { startsAt: tomorrowIst("18:00") })).status, 409, "moving outside the shift");
    ok(await call(a, "POST", org(a, "/appointments"), { customerId, title: "Owner call", durationMinutes: 30, assignedUserId: a.userId, startsAt: tomorrowIst("16:00") }), "no shifts: no check");

    const list = ok(await call(a, "GET", org(a, "/appointments")), "list");
    assert.equal(list.find((x: any) => x.id === forced.id).offShift, true);
    assert.equal(list.find((x: any) => x.id === morning.id).offShift, false);

    const at10 = ok(await call(a, "GET", org(a, `/appointments/availability?startsAt=${encodeURIComponent(tomorrowIst("10:00"))}&durationMinutes=30`)), "availability 10:00");
    const doctorAt10 = at10.find((m: any) => m.userId === doctor.userId);
    assert.equal(doctorAt10.shift, "on");
    assert.equal(doctorAt10.busy, true, "already booked at 10:00");
    assert.equal(at10.find((m: any) => m.userId === a.userId).shift, "none");
    const at15 = ok(await call(a, "GET", org(a, `/appointments/availability?startsAt=${encodeURIComponent(tomorrowIst("15:00"))}&durationMinutes=30`)), "availability 15:00");
    assert.deepEqual([at15.find((m: any) => m.userId === doctor.userId).shift, at15.find((m: any) => m.userId === doctor.userId).busy], ["off", false]);
    assert.ok(!JSON.stringify(ok(await call(b, "GET", org(b, `/appointments/availability?startsAt=${encodeURIComponent(tomorrowIst("10:00"))}`)), "B availability")).includes(doctor.userId), "B cannot see A's staff");
  });
});
