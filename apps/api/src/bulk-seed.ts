import "reflect-metadata";
import * as argon2 from "argon2";
import { prisma, runAsSystem, withAppendOnlyLifted, type Prisma } from "@zyva/database";

/**
 * Bulk demo data for the "Zyva Demo Clinic" (run `pnpm demo:seed` first): 4 branches, 6 team
 * categories, 2 custom roles, 5 shifts, 30 staff, 1,000 customers, 1,000 leads with stage history,
 * 1,000 appointments, ~800 follow-ups, tags, consents and marketing spend.
 *
 * Every row it creates has an id starting with "5eed", so running it again first removes exactly
 * what it created before (plus anything attached to seeded customers or leads), then re-creates it.
 * Random choices come from a fixed seed, so each run produces the same data relative to today.
 */
const ORG = "00000000-0000-4000-8000-000000000001";
const DEMO_OWNER = "00000000-0000-4000-8000-000000000002";
const DEMO_PASSWORD = "ZyvaDemo!2026";
const COUNTS = { customers: 1000, leads: 1000, appointments: 1000 };
const DAY = 86_400_000;
const IST_OFFSET_MIN = 330;

// ---------- Deterministic helpers ----------
let state = 20261204;
/** mulberry32: small, fast, seeded pseudo-random numbers in [0, 1). */
function rand() {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
const chance = (p: number) => rand() < p;
/** Picks a key with the given relative weights. */
function weighted<K extends string>(weights: Record<K, number>): K {
  const entries = Object.entries(weights) as Array<[K, number]>;
  let roll = rand() * entries.reduce((sum, [, w]) => sum + w, 0);
  for (const [key, w] of entries) { roll -= w; if (roll <= 0) return key; }
  return entries[0]![0];
}
/** Seed ids: 5eedTTTT-0000-4000-8000-NNNNNNNNNNNN (TTTT = table code, N = row number). */
const sid = (table: number, n: number) => `5eed${table.toString(16).padStart(4, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const T = { branch: 1, category: 2, role: 3, shift: 4, user: 5, membership: 6, customer: 7, lead: 8, appointment: 9, task: 10, consent: 11, tag: 12, event: 13, shiftAssignment: 14 };

/** Today's date in India, and a helper for "N days from today at HH:MM India time". */
const todayIst = (() => { const d = new Date(Date.now() + IST_OFFSET_MIN * 60_000); return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate() }; })();
const istAt = (dayOffset: number, minutes: number) => new Date(Date.UTC(todayIst.y, todayIst.m, todayIst.d + dayOffset) + (minutes - IST_OFFSET_MIN) * 60_000);
const istWeekday = (dayOffset: number) => new Date(Date.UTC(todayIst.y, todayIst.m, todayIst.d + dayOffset)).getUTCDay();
/** A moment `daysAgo` days back, at a random clinic hour. */
const pastAt = (daysAgo: number) => istAt(-daysAgo, int(9 * 60, 19 * 60));

// ---------- Reference data ----------
const FIRST = ["Aarav", "Vivaan", "Aditya", "Vihaan", "Arjun", "Sai", "Reyansh", "Ayaan", "Krishna", "Ishaan", "Rohan", "Karthik", "Rahul", "Vikram", "Siddharth", "Nikhil", "Manoj", "Suresh", "Rajesh", "Anil", "Ananya", "Diya", "Aadhya", "Saanvi", "Pari", "Ira", "Myra", "Kavya", "Priya", "Sneha", "Pooja", "Divya", "Lakshmi", "Meera", "Nandini", "Shruti", "Harini", "Keerthana", "Deepika", "Swathi", "Farhan", "Imran", "Zoya", "Ayesha", "Joseph", "Maria", "Thomas", "Anjali", "Gaurav", "Neha", "Varun", "Tanvi", "Yash", "Ritika", "Abhishek", "Bhavana", "Chetan", "Gayathri", "Hemant", "Jyothi"];
const LAST = ["Sharma", "Verma", "Iyer", "Reddy", "Nair", "Menon", "Rao", "Gowda", "Patel", "Shah", "Mehta", "Gupta", "Kumar", "Singh", "Das", "Bose", "Mukherjee", "Pillai", "Hegde", "Shetty", "Kulkarni", "Joshi", "Desai", "Naidu", "Krishnan", "Subramanian", "Fernandes", "D'Souza", "Khan", "Siddiqui", "Agarwal", "Bhat", "Chopra", "Malhotra", "Kapoor", "Banerjee", "Prasad", "Murthy", "Varghese", "Jain"];
const SOURCES = { "Walk-in": 14, "Phone call": 14, WhatsApp: 16, Website: 14, Instagram: 10, Facebook: 8, "Google Ads": 12, Referral: 10, "Manual entry": 2 } as const;
const PAID_SOURCES = ["Google Ads", "Facebook", "Instagram", "Website"];
const BRANCHES = [
  { n: 1, name: "Indiranagar", city: "Bengaluru" },
  { n: 2, name: "Whitefield", city: "Bengaluru" },
  { n: 3, name: "Jayanagar", city: "Bengaluru" },
  { n: 4, name: "Koramangala", city: "Bengaluru" },
];
const CATEGORIES = [
  { n: 1, key: "frontdesk", name: "Front desk", color: "mint", description: "Reception, walk-ins and billing" },
  { n: 2, key: "doctors", name: "Doctors", color: "blue", description: "Dentists and consultants" },
  { n: 3, key: "hygienists", name: "Hygienists", color: "purple", description: "Cleaning and preventive care" },
  { n: 4, key: "telecallers", name: "Tele-callers", color: "peach", description: "Call back enquiries and confirm visits" },
  { n: 5, key: "marketing", name: "Marketing", color: "pink", description: "Campaigns and online enquiries" },
  { n: 6, key: "managers", name: "Clinic managers", color: "slate", description: "Branch and operations leads" },
] as const;
type CategoryKey = (typeof CATEGORIES)[number]["key"];
const ROLES = [
  { n: 1, key: "clinician", name: "Clinician", description: "Doctors and hygienists", permissions: ["records.write", "customers.export"] },
  { n: 2, key: "frontdesk", name: "Front desk", description: "Reception staff", permissions: ["records.write", "customers.import", "customers.merge"] },
];
const SHIFTS = [
  { n: 1, key: "morning", name: "Morning OPD", start: "09:00", end: "13:00", days: [1, 2, 3, 4, 5, 6], branch: null },
  { n: 2, key: "evening", name: "Evening OPD", start: "16:00", end: "20:00", days: [1, 2, 3, 4, 5, 6], branch: null },
  { n: 3, key: "fullday", name: "Full day", start: "10:00", end: "18:00", days: [1, 2, 3, 4, 5], branch: null },
  { n: 4, key: "weekend", name: "Weekend clinic", start: "10:00", end: "14:00", days: [0, 6], branch: null },
  { n: 5, key: "late", name: "Whitefield late", start: "12:00", end: "21:00", days: [1, 2, 3, 4, 5, 6], branch: 2 },
] as const;
type ShiftKey = (typeof SHIFTS)[number]["key"];
/** Staff plan: team, role (built-in or custom role key), how many, and which shifts each gets in turn. */
const STAFF_PLAN: Array<{ team: CategoryKey; role: string; count: number; shifts: ShiftKey[][] }> = [
  { team: "doctors", role: "custom:clinician", count: 8, shifts: [["morning"], ["evening"], ["morning", "evening"], ["fullday"], ["morning", "weekend"], ["late"]] },
  { team: "hygienists", role: "custom:clinician", count: 4, shifts: [["morning"], ["evening"], ["fullday"]] },
  { team: "frontdesk", role: "custom:frontdesk", count: 6, shifts: [["morning"], ["evening"], ["fullday"], ["weekend", "morning"]] },
  { team: "telecallers", role: "SUPPORT_EXECUTIVE", count: 7, shifts: [["fullday"], ["morning"], ["evening"]] },
  { team: "marketing", role: "MARKETING_MANAGER", count: 2, shifts: [[]] },
  { team: "managers", role: "ADMIN", count: 2, shifts: [[]] },
];
const APPOINTMENT_TITLES = ["Consultation", "Follow-up visit", "Teeth cleaning", "Root canal review", "Braces adjustment", "Implant consultation", "Whitening session", "X-ray review", "Kids check-up", "Crown fitting"];
const TASK_TITLES = ["Call back about enquiry", "Share treatment cost estimate", "Confirm appointment slot", "Send clinic location on WhatsApp", "Follow up after consultation", "Check insurance details", "Remind about pending payment", "Ask for feedback"];
const LOST_REASONS = ["Price too high", "Chose another clinic", "Not reachable", "Location too far", "Only enquiring", "Timing did not suit"];
const TAGS = ["VIP", "Insurance", "Braces", "Implant", "Whitening", "Kids", "Corporate", "Senior citizen"];

const phoneDigits = new Set<string>();
function newPhone() {
  let digits: string;
  do digits = `${pick(["9", "8", "7", "6"])}${String(int(0, 999_999_999)).padStart(9, "0")}`; while (phoneDigits.has(digits));
  phoneDigits.add(digits);
  return { phone: `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`, phoneNormalized: `91${digits}` };
}
const emailFor = (first: string, last: string, n: number) => `${first}.${last}${n}`.toLowerCase().replace(/[^a-z0-9.]/g, "") + "@example.test";

async function main() {
  if (process.env.NODE_ENV !== "development" || process.env.DEMO_LOGIN_ENABLED !== "true") {
    throw new Error("The bulk seed is restricted to NODE_ENV=development with DEMO_LOGIN_ENABLED=true.");
  }
  const started = Date.now();
  const passwordHash = await argon2.hash(DEMO_PASSWORD, { type: argon2.argon2id });

  await runAsSystem(() => prisma.$transaction(async (tx) => {
    const organisation = await tx.organisation.findUnique({ where: { id: ORG } });
    if (!organisation) throw new Error("Zyva Demo Clinic not found. Run `pnpm demo:seed` first.");
    const pipeline = await tx.pipeline.findFirst({ where: { organisationId: ORG, isDefault: true }, include: { stages: { orderBy: { position: "asc" } } } });
    if (!pipeline || !pipeline.stages.length) throw new Error("The demo clinic has no default pipeline. Run `pnpm demo:seed` first.");

    await removePreviousSeed(tx);

    // ---- Branches, categories, roles, shifts ----
    const mainBranch = await tx.branch.findFirst({ where: { organisationId: ORG, name: "Main branch" }, select: { id: true } });
    await tx.branch.createMany({ data: BRANCHES.map((b) => ({ id: sid(T.branch, b.n), organisationId: ORG, name: b.name, city: b.city, timezone: "Asia/Kolkata" })) });
    const branchIds = [...(mainBranch ? [mainBranch.id] : []), ...BRANCHES.map((b) => sid(T.branch, b.n))];
    const branchCity = new Map<string, string>([...(mainBranch ? [[mainBranch.id, "Bengaluru"] as const] : []), ...BRANCHES.map((b) => [sid(T.branch, b.n), b.city] as const)]);
    await tx.teamCategory.createMany({ data: CATEGORIES.map((c) => ({ id: sid(T.category, c.n), organisationId: ORG, name: c.name, color: c.color, description: c.description })) });
    const categoryId = (key: CategoryKey) => sid(T.category, CATEGORIES.find((c) => c.key === key)!.n);
    await tx.role.createMany({ data: ROLES.map((r) => ({ id: sid(T.role, r.n), organisationId: ORG, name: r.name, description: r.description, permissions: r.permissions })) });
    await tx.shift.createMany({ data: SHIFTS.map((s) => ({ id: sid(T.shift, s.n), organisationId: ORG, name: s.name, startTime: s.start, endTime: s.end, days: [...s.days], branchId: s.branch ? sid(T.branch, s.branch) : null })) });
    const shiftByKey = new Map(SHIFTS.map((s) => [s.key, s] as const));

    // ---- Staff ----
    type Staff = { userId: string; membershipId: string; team: CategoryKey; branchId: string; shifts: ShiftKey[]; active: boolean; createdAt: Date };
    const staff: Staff[] = [];
    const users: Prisma.UserCreateManyInput[] = [];
    const memberships: Prisma.MembershipCreateManyInput[] = [];
    const assignments: Prisma.ShiftAssignmentCreateManyInput[] = [];
    const usedNames = new Set<string>();
    let n = 0;
    for (const plan of STAFF_PLAN) {
      for (let i = 0; i < plan.count; i++) {
        n++;
        let first: string, last: string;
        do { first = pick(FIRST); last = pick(LAST); } while (usedNames.has(`${first} ${last}`));
        usedNames.add(`${first} ${last}`);
        const title = plan.team === "doctors" ? "Dr. " : "";
        const email = `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, "") + "@staff.zyva.test";
        const userId = sid(T.user, n), membershipId = sid(T.membership, n);
        // A couple of pending invitations and one suspended member, so those states are visible.
        const status = n === 19 || n === 26 ? "INVITED" : n === 23 ? "SUSPENDED" : "ACTIVE";
        const createdAt = pastAt(int(30, 400));
        users.push({ id: userId, email, emailNormalized: email, fullName: `${title}${first} ${last}`, passwordHash, emailVerifiedAt: status === "INVITED" ? null : createdAt, createdAt });
        const custom = plan.role.startsWith("custom:") ? ROLES.find((r) => `custom:${r.key}` === plan.role)! : null;
        const shifts = plan.shifts[i % plan.shifts.length]!;
        const branchId = shifts.includes("late") ? sid(T.branch, 2) : branchIds[n % branchIds.length]!;
        memberships.push({
          id: membershipId, organisationId: ORG, userId, role: custom ? "CUSTOM" : plan.role as Prisma.MembershipCreateManyInput["role"], customRoleId: custom ? sid(T.role, custom.n) : null,
          status, teamCategoryId: categoryId(plan.team), branchId, invitedById: DEMO_OWNER, createdAt,
          ...(status === "INVITED" ? { inviteExpiresAt: new Date(Date.now() - DAY), inviteCreatedUser: true } : {}),
        });
        shifts.forEach((key) => assignments.push({ id: sid(T.shiftAssignment, assignments.length + 1), organisationId: ORG, shiftId: sid(T.shift, shiftByKey.get(key)!.n), membershipId }));
        staff.push({ userId, membershipId, team: plan.team, branchId, shifts, active: status === "ACTIVE", createdAt });
      }
    }
    await tx.user.createMany({ data: users });
    await tx.membership.createMany({ data: memberships });
    await tx.shiftAssignment.createMany({ data: assignments });
    const activeIn = (...teams: CategoryKey[]) => staff.filter((s) => s.active && teams.includes(s.team));
    const owners = activeIn("telecallers", "frontdesk");
    const clinicians = activeIn("doctors", "hygienists");

    // ---- Tags ----
    await tx.tag.createMany({ data: TAGS.map((name, i) => ({ id: sid(T.tag, i + 1), organisationId: ORG, name })), skipDuplicates: true });
    const tagIds = (await tx.tag.findMany({ where: { organisationId: ORG, name: { in: TAGS } }, select: { id: true } })).map((t) => t.id);

    // ---- Customers ----
    type SeedCustomer = { id: string; fullName: string; source: string; branchId: string; createdAt: Date; ownerId: string | null };
    const customers: SeedCustomer[] = [];
    const customerRows: Prisma.CustomerCreateManyInput[] = [];
    const customerTags: Prisma.CustomerTagCreateManyInput[] = [];
    const consents: Prisma.ConsentRecordCreateManyInput[] = [];
    for (let i = 1; i <= COUNTS.customers; i++) {
      const first = pick(FIRST), last = pick(LAST);
      // A few near-duplicates (same phone, slightly different name) for the duplicate finder.
      const duplicateOf = i > 50 && i % 83 === 0 ? customerRows[int(0, customerRows.length - 1)] : undefined;
      const phone = duplicateOf ? { phone: duplicateOf.phone!, phoneNormalized: duplicateOf.phoneNormalized! } : newPhone();
      const fullName = duplicateOf ? `${duplicateOf.fullName.split(" ")[0]} ${pick(LAST)}` : `${first} ${last}`;
      const email = chance(0.6) ? emailFor(first, last, i) : null;
      // More recent customers than old ones: square the random age.
      const createdAt = pastAt(Math.floor(rand() ** 2 * 365));
      const branchId = pick(branchIds);
      const source = weighted(SOURCES);
      const owner = chance(0.7) ? pick(owners).userId : null;
      const id = sid(T.customer, i);
      customerRows.push({
        id, organisationId: ORG, branchId, assignedUserId: owner, fullName, ...phone, email, emailNormalized: email,
        city: branchCity.get(branchId) ?? "Bengaluru", preferredChannel: pick(["WHATSAPP", "WHATSAPP", "PHONE", "EMAIL", "SMS"] as const),
        source, status: weighted({ ACTIVE: 45, PROSPECT: 45, INACTIVE: 10 }), createdAt,
        lastInteractionAt: new Date(Math.min(Date.now(), createdAt.getTime() + int(0, 60) * DAY)),
      });
      customers.push({ id, fullName, source, branchId, createdAt, ownerId: owner });
      if (chance(0.4)) {
        const chosen = new Set([pick(tagIds), ...(chance(0.3) ? [pick(tagIds)] : [])]);
        chosen.forEach((tagId) => customerTags.push({ organisationId: ORG, customerId: id, tagId, createdAt }));
      }
      if (chance(0.6)) {
        consents.push({ id: sid(T.consent, consents.length + 1), organisationId: ORG, customerId: id, channel: "WHATSAPP", purpose: "Appointment reminders and offers", action: "GRANTED", source: pick(["Front desk form", "Website form", "WhatsApp opt-in"]), policyVersion: "2026-01", occurredAt: createdAt });
        if (chance(0.06)) consents.push({ id: sid(T.consent, consents.length + 1), organisationId: ORG, customerId: id, channel: "WHATSAPP", purpose: "Appointment reminders and offers", action: "WITHDRAWN", source: "Customer replied STOP", policyVersion: "2026-01", occurredAt: new Date(createdAt.getTime() + int(5, 60) * DAY) });
      }
      if (email && chance(0.35)) consents.push({ id: sid(T.consent, consents.length + 1), organisationId: ORG, customerId: id, channel: "EMAIL", purpose: "Newsletters and offers", action: "GRANTED", source: "Website form", policyVersion: "2026-01", occurredAt: createdAt });
    }
    await tx.customer.createMany({ data: customerRows });
    await tx.customerTag.createMany({ data: customerTags, skipDuplicates: true });
    await tx.consentRecord.createMany({ data: consents });

    // ---- Leads, their stage history, and follow-ups ----
    const stages = pipeline.stages;
    const openStages = stages.filter((s) => s.outcome === "OPEN");
    const won = stages.find((s) => s.outcome === "WON")!, lost = stages.find((s) => s.outcome === "LOST")!;
    const leadRows: Prisma.LeadCreateManyInput[] = [];
    const events: Prisma.LeadEventCreateManyInput[] = [];
    const tasks: Prisma.FollowUpTaskCreateManyInput[] = [];
    const leadsByCustomer = new Map<string, string>();
    const event = (row: Omit<Prisma.LeadEventCreateManyInput, "id" | "organisationId">) => events.push({ id: sid(T.event, events.length + 1), organisationId: ORG, ...row });
    const withLeads = Math.round(COUNTS.customers * 0.88);
    for (let i = 1; i <= COUNTS.leads; i++) {
      // Most customers have one lead, some returning customers a second; the rest have none (imported, existing patients).
      const customer = i <= withLeads ? customers[i - 1]! : customers[int(0, withLeads - 1)]!;
      const createdAt = i <= withLeads ? new Date(customer.createdAt.getTime() + int(0, 3600_000)) : pastAt(int(0, 90));
      const ageDays = (Date.now() - createdAt.getTime()) / DAY;
      const outcome = ageDays < 7 ? weighted({ OPEN: 92, WON: 5, LOST: 3 }) : weighted({ OPEN: 40, WON: 34, LOST: 26 });
      const openIndex = ageDays < 7 ? int(0, 1) : int(0, openStages.length - 1);
      const stage = outcome === "WON" ? won : outcome === "LOST" ? lost : openStages[openIndex]!;
      const team = weighted({ telecallers: 50, frontdesk: 30, none: 20 });
      const pool = team === "none" ? owners : activeIn(team);
      const assignee = chance(0.9) ? pick(pool).userId : null;
      const id = sid(T.lead, i);
      const closedAt = new Date(Math.min(Date.now(), createdAt.getTime() + int(1, 30) * DAY));
      const status = outcome === "WON" ? "CONVERTED" : outcome === "LOST" ? "LOST" : "OPEN";
      leadRows.push({
        id, organisationId: ORG, branchId: customer.branchId, customerId: customer.id, stageId: stage.id, assignedUserId: assignee,
        teamCategoryId: team === "none" ? null : categoryId(team), source: i <= withLeads ? customer.source : weighted(SOURCES),
        priority: weighted({ LOW: 15, NORMAL: 55, HIGH: 22, URGENT: 8 }), status, createdAt,
        followUpAt: status === "OPEN" ? istAt(int(-5, 10), int(10 * 60, 18 * 60)) : null,
        convertedAt: status === "CONVERTED" ? closedAt : null, lostAt: status === "LOST" ? closedAt : null,
        lostReason: status === "LOST" ? pick(LOST_REASONS) : null,
      });
      if (!leadsByCustomer.has(customer.id)) leadsByCustomer.set(customer.id, id);

      // History: created in the first stage, then moved forward stage by stage to where it is now.
      event({ leadId: id, actorUserId: assignee, eventType: "CREATED", toValue: openStages[0]!.id, createdAt });
      if (assignee) event({ leadId: id, actorUserId: null, eventType: "ASSIGNED", toValue: assignee, note: "Assigned by automation", createdAt: new Date(createdAt.getTime() + 60_000) });
      const reached = outcome === "OPEN" ? openIndex : outcome === "WON" ? int(1, openStages.length - 1) : int(0, openStages.length - 1);
      const path = [...openStages.slice(1, reached + 1), ...(outcome === "OPEN" ? [] : [stage])];
      let previous = openStages[0]!.id;
      const span = (outcome === "OPEN" ? Math.max(ageDays, 0.1) : (closedAt.getTime() - createdAt.getTime()) / DAY) * DAY;
      path.forEach((step, k) => {
        const at = new Date(createdAt.getTime() + ((k + 1) / (path.length + 1)) * span);
        event({ leadId: id, actorUserId: assignee, eventType: "STAGE_CHANGED", fromValue: previous, toValue: step.id, createdAt: at });
        previous = step.id;
      });
      if (status !== "OPEN") event({ leadId: id, actorUserId: assignee, eventType: "STATUS_CHANGED", fromValue: "OPEN", toValue: status, createdAt: closedAt });

      // Follow-ups: open leads get a next step (some already overdue); many older leads have done ones.
      if (status === "OPEN") {
        tasks.push({ id: sid(T.task, tasks.length + 1), organisationId: ORG, branchId: customer.branchId, customerId: customer.id, leadId: id, assignedUserId: assignee, title: `${pick(TASK_TITLES)}: ${customer.fullName}`.slice(0, 180), dueAt: istAt(int(-6, 7), int(10 * 60, 18 * 60)), status: "OPEN", createdAt });
      } else if (chance(0.45)) {
        tasks.push({ id: sid(T.task, tasks.length + 1), organisationId: ORG, branchId: customer.branchId, customerId: customer.id, leadId: id, assignedUserId: assignee, title: `${pick(TASK_TITLES)}: ${customer.fullName}`.slice(0, 180), dueAt: closedAt, status: chance(0.85) ? "COMPLETED" : "CANCELLED", completedAt: closedAt, createdAt });
      }
    }
    await tx.lead.createMany({ data: leadRows });
    await tx.leadEvent.createMany({ data: events });

    // ---- Appointments: inside each clinician's shifts, never double-booked ----
    const booked = new Set<string>();
    const appointmentRows: Prisma.AppointmentCreateManyInput[] = [];
    let attempts = 0;
    while (appointmentRows.length < COUNTS.appointments && attempts++ < COUNTS.appointments * 30) {
      const clinician = pick(clinicians);
      const dayOffset = int(-75, 30);
      const weekday = istWeekday(dayOffset);
      const shifts = clinician.shifts.map((key) => shiftByKey.get(key)!).filter((s) => (s.days as readonly number[]).includes(weekday));
      // About 2% are booked outside the person's shifts on purpose ("book anyway"), to show the warning badge.
      const offShift = !shifts.length || chance(0.02);
      if (!shifts.length && !chance(0.05)) continue;
      const shift = shifts.length ? pick(shifts) : null;
      const startMin = shift ? Number(shift.start.slice(0, 2)) * 60 : 18 * 60;
      const endMin = shift ? Number(shift.end.slice(0, 2)) * 60 : 20 * 60;
      const duration = pick([30, 30, 30, 45, 60]);
      const slot = offShift && shift ? endMin : startMin + int(0, Math.max(0, (endMin - startMin - duration) / 15)) * 15;
      const key = `${clinician.userId}|${dayOffset}|`;
      const covers = Array.from({ length: duration / 15 }, (_, k) => `${key}${slot + k * 15}`);
      if (covers.some((c) => booked.has(c))) continue;
      covers.forEach((c) => booked.add(c));
      const customer = pick(customers);
      const startsAt = istAt(dayOffset, slot);
      const past = startsAt.getTime() < Date.now();
      const status = past ? weighted({ COMPLETED: 72, NO_SHOW: 14, CANCELLED: 14 }) : weighted({ SCHEDULED: 58, CONFIRMED: 32, CANCELLED: 10 });
      appointmentRows.push({
        id: sid(T.appointment, appointmentRows.length + 1), organisationId: ORG, branchId: clinician.branchId, customerId: customer.id,
        leadId: chance(0.5) ? leadsByCustomer.get(customer.id) ?? null : null, assignedUserId: clinician.userId,
        title: pick(APPOINTMENT_TITLES), startsAt, endsAt: new Date(startsAt.getTime() + duration * 60_000), status,
        reminderMinutesBefore: 1440, statusChangedAt: status === "SCHEDULED" ? null : new Date(Math.min(Date.now(), startsAt.getTime() + duration * 60_000)),
        createdAt: new Date(startsAt.getTime() - int(1, 14) * DAY),
      });
      // No-shows get a "call to rebook" follow-up, as the app creates.
      if (status === "NO_SHOW") tasks.push({ id: sid(T.task, tasks.length + 1), organisationId: ORG, branchId: clinician.branchId, customerId: customer.id, assignedUserId: customer.ownerId, title: `Missed appointment: call ${customer.fullName} to rebook`.slice(0, 180), dueAt: new Date(startsAt.getTime() + DAY), status: chance(0.6) ? "COMPLETED" : "OPEN", createdAt: startsAt });
    }
    await tx.appointment.createMany({ data: appointmentRows });
    await tx.followUpTask.createMany({ data: tasks.map((t) => t.status === "COMPLETED" && !t.completedAt ? { ...t, completedAt: t.dueAt } : t) });

    // ---- Marketing spend for the cost-per-lead report (only months without spend already entered) ----
    const spend: Prisma.SourceSpendCreateManyInput[] = [];
    for (let back = 0; back < 6; back++) {
      const month = new Date(Date.UTC(todayIst.y, todayIst.m - back, 1));
      for (const source of PAID_SOURCES) spend.push({ organisationId: ORG, source, month, amountPaise: BigInt(int(15_000, 90_000) * 100) });
    }
    await tx.sourceSpend.createMany({ data: spend, skipDuplicates: true });

    process.stdout.write([
      `Bulk demo data ready in Zyva Demo Clinic (${((Date.now() - started) / 1000).toFixed(1)} s):`,
      `  ${BRANCHES.length} branches, ${CATEGORIES.length} team categories, ${ROLES.length} custom roles, ${SHIFTS.length} shifts`,
      `  ${staff.length} staff (sign in as any of them with password ${DEMO_PASSWORD}), e.g. ${users[0]!.email}`,
      `  ${customerRows.length} customers, ${leadRows.length} leads (${events.length} history events), ${appointmentRows.length} appointments, ${tasks.length} follow-ups`,
      `  ${customerTags.length} tag assignments, ${consents.length} consent records, marketing spend for ${PAID_SOURCES.length} sources × 6 months`,
      "",
    ].join("\n"));
  }, { timeout: 180_000, maxWait: 30_000 }));
}

/** Removes everything a previous run created (ids starting with 5eed) and anything attached to seeded customers or leads. */
async function removePreviousSeed(tx: Prisma.TransactionClient) {
  const seeded = (column = "id") => `"${column}"::text LIKE '5eed%'`;
  const run = (sql: string) => tx.$executeRawUnsafe(sql, ORG);
  // Detach the organisation's own records from seeded branches, teams and roles before those go.
  for (const table of ["Customer", "Lead", "FollowUpTask", "Appointment", "Membership", "Shift"]) {
    await run(`UPDATE "${table}" SET "branchId" = NULL WHERE "organisationId" = $1::uuid AND ${seeded("branchId")} AND NOT ${seeded()}`);
  }
  await run(`UPDATE "Lead" SET "teamCategoryId" = NULL WHERE "organisationId" = $1::uuid AND ${seeded("teamCategoryId")} AND NOT ${seeded()}`);
  await run(`UPDATE "Membership" SET "teamCategoryId" = NULL WHERE "organisationId" = $1::uuid AND ${seeded("teamCategoryId")} AND NOT ${seeded()}`);
  await run(`UPDATE "Membership" SET "customRoleId" = NULL, "role" = 'SUPPORT_EXECUTIVE' WHERE "organisationId" = $1::uuid AND ${seeded("customRoleId")} AND NOT ${seeded()}`);
  const attached = `("customerId"::text LIKE '5eed%' OR "leadId"::text LIKE '5eed%' OR "id"::text LIKE '5eed%')`;
  await run(`DELETE FROM "LeadEvent" WHERE "organisationId" = $1::uuid AND (${seeded("leadId")} OR ${seeded()})`);
  await run(`DELETE FROM "FollowUpTask" WHERE "organisationId" = $1::uuid AND ${attached}`);
  await run(`DELETE FROM "Appointment" WHERE "organisationId" = $1::uuid AND ${attached}`);
  await run(`DELETE FROM "Message" WHERE "organisationId" = $1::uuid AND ${seeded("customerId")}`);
  // Consent rows are append-only; the development role owns the tables and may lift that for demo data only.
  await withAppendOnlyLifted(tx, () => run(`DELETE FROM "ConsentRecord" WHERE "organisationId" = $1::uuid AND (${seeded("customerId")} OR ${seeded()})`));
  await run(`DELETE FROM "CustomerTag" WHERE "organisationId" = $1::uuid AND (${seeded("customerId")} OR ${seeded("tagId")})`);
  await run(`DELETE FROM "Lead" WHERE "organisationId" = $1::uuid AND (${seeded("customerId")} OR ${seeded()})`);
  await run(`DELETE FROM "Customer" WHERE "organisationId" = $1::uuid AND ${seeded()}`);
  await run(`DELETE FROM "Tag" WHERE "organisationId" = $1::uuid AND ${seeded()}`);
  await run(`DELETE FROM "ShiftAssignment" WHERE "organisationId" = $1::uuid AND (${seeded("shiftId")} OR ${seeded("membershipId")} OR ${seeded()})`);
  await run(`DELETE FROM "Shift" WHERE "organisationId" = $1::uuid AND ${seeded()}`);
  await tx.$executeRawUnsafe(`DELETE FROM "Membership" WHERE ${seeded("userId")} OR ${seeded()}`);
  await run(`DELETE FROM "Role" WHERE "organisationId" = $1::uuid AND ${seeded()}`);
  await run(`DELETE FROM "TeamCategory" WHERE "organisationId" = $1::uuid AND ${seeded()}`);
  await run(`DELETE FROM "Branch" WHERE "organisationId" = $1::uuid AND ${seeded()}`);
  await tx.$executeRawUnsafe(`DELETE FROM "User" WHERE ${seeded()}`);
}

main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
