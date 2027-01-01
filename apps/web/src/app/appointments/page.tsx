"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CalendarPlus, ChevronLeft, ChevronRight } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SidePanel } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Status = "SCHEDULED" | "CONFIRMED" | "COMPLETED" | "NO_SHOW" | "CANCELLED";
type Appointment = { id: string; title: string; startsAt: string; endsAt: string; status: Status; offShift?: boolean; customer: { id: string; fullName: string; phone: string | null }; assignedUser: { id: string; fullName: string } | null; branch: { name: string } | null };
type Customer = { id: string; fullName: string; phone: string | null };
/** A team member's availability for the chosen time (GET /appointments/availability). */
type Staff = { userId: string; fullName: string; category: { id: string; name: string } | null; shift: "on" | "off" | "none"; busy: boolean };
type Override = { allowOverlap?: boolean; allowOffShift?: boolean };
const STAFF_NOTE = (s: Staff) => s.busy ? " (already booked)" : s.shift === "on" ? " (on shift)" : s.shift === "off" ? " (off shift)" : "";
/** Free and on shift first, then free with no schedule, then off shift, then booked. */
const staffRank = (s: Staff) => (s.busy ? 3 : 0) + (s.shift === "off" ? 2 : s.shift === "none" ? 1 : 0);

const STATUS: Record<Status, [string, string]> = { SCHEDULED: ["Scheduled", ""], CONFIRMED: ["Confirmed", "green"], COMPLETED: ["Completed", "green"], NO_SHOW: ["No-show", "amber"], CANCELLED: ["Cancelled", "grey"] };
const DAY = 24 * 3600 * 1000;
const startOfWeek = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
/** First name for a tight space, skipping a title such as "Dr." or "Ms.". */
const shortName = (name: string) => name.split(" ").find((w) => !/^(dr|mr|mrs|ms|prof)\.?$/i.test(w)) ?? name;
const minutes = (a: Appointment) => Math.round((+new Date(a.endsAt) - +new Date(a.startsAt)) / 60000);

export default function AppointmentsPage() {
  const orgId = useOrganisationId();
  const [weekStart, setWeekStart] = useState(() => startOfWeek(new Date()));
  const [items, setItems] = useState<Appointment[] | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [booking, setBooking] = useState<string | null>(null);
  const [openId, setOpenId] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    try { setItems(await api<Appointment[]>(`/organisations/${orgId}/appointments?from=${weekStart.toISOString()}&to=${new Date(weekStart.getTime() + 7 * DAY).toISOString()}`)); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load appointments"); setItems([]); }
  }, [orgId, weekStart]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (orgId) api<{ data: Customer[] }>(`/organisations/${orgId}/customers?limit=100`).then((c) => setCustomers(c.data)).catch((e) => setError(e.message)); }, [orgId]);

  // Bucket the week's appointments by local day, in time order.
  const days = useMemo(() => {
    const map = new Map<string, Appointment[]>();
    for (let i = 0; i < 7; i++) map.set(new Date(weekStart.getTime() + i * DAY).toDateString(), []);
    for (const a of [...(items ?? [])].sort((x, y) => +new Date(x.startsAt) - +new Date(y.startsAt))) map.get(new Date(a.startsAt).toDateString())?.push(a);
    return [...map.entries()];
  }, [items, weekStart]);
  const counts = useMemo(() => {
    const list = items ?? [];
    const done = list.filter((a) => a.status === "COMPLETED").length, missed = list.filter((a) => a.status === "NO_SHOW").length;
    return { total: list.filter((a) => a.status !== "CANCELLED").length, confirmed: list.filter((a) => a.status === "CONFIRMED").length, done, missed, showRate: done + missed ? Math.round((done / (done + missed)) * 100) : null };
  }, [items]);

  async function setStatus(id: string, status: Status) {
    setError("");
    try { await api(`/organisations/${orgId}/appointments/${id}`, { method: "PATCH", body: JSON.stringify({ status }) }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to update"); }
  }
  const range = `${weekStart.toLocaleDateString("en-IN", { day: "numeric", month: "short" })} – ${new Date(weekStart.getTime() + 6 * DAY).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`;
  const isThisWeek = weekStart.getTime() === startOfWeek(new Date()).getTime();
  const opened = items?.find((a) => a.id === openId) ?? null;
  /** A new booking from a day column starts at 10:00 that day (or the next hour, if that's today). */
  const bookOn = (day: string) => { const d = new Date(day); const now = new Date(); if (d.toDateString() === now.toDateString()) { d.setHours(Math.min(now.getHours() + 1, 20), 0, 0, 0); } else d.setHours(10, 0, 0, 0); setBooking(localInput(d)); };

  return <AppShell section="Appointments">
    <div className="page-head">
      <div><h1>Appointments</h1><p>Meetings, visits and calls with customers. A reminder follow-up is added for each booking, and a missed one creates a task to rebook.</p></div>
      <button className="button" onClick={() => { const t = new Date(Date.now() + DAY); t.setHours(10, 0, 0, 0); setBooking(localInput(t)); }}><CalendarPlus size={15} /> Book appointment</button>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    <div className="toolbar">
      <div className="week-nav">
        <button type="button" className="icon-button" aria-label="Previous week" onClick={() => setWeekStart(new Date(weekStart.getTime() - 7 * DAY))}><ChevronLeft size={16} /></button>
        <button type="button" className="icon-button" aria-label="Next week" onClick={() => setWeekStart(new Date(weekStart.getTime() + 7 * DAY))}><ChevronRight size={16} /></button>
        <strong>{range}</strong>
      </div>
      {!isThisWeek && <button type="button" className="button secondary compact" onClick={() => setWeekStart(startOfWeek(new Date()))}>This week</button>}
      <span className="toolbar-spacer" />
      <span className="week-stats"><span><strong>{counts.total}</strong> booked</span><span><strong>{counts.confirmed}</strong> confirmed</span><span><strong>{counts.showRate === null ? "—" : `${counts.showRate}%`}</strong> showed up</span></span>
    </div>

    <div className="week-grid" aria-busy={items === null}>
      {days.map(([day, list]) => { const d = new Date(day); const today = d.toDateString() === new Date().toDateString(); const past = d < new Date(new Date().setHours(0, 0, 0, 0));
        return <section key={day} className={`week-day ${today ? "today" : ""} ${past ? "past" : ""}`} aria-label={d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })}>
          <header><span>{d.toLocaleDateString("en-IN", { weekday: "short" })}</span><strong>{d.getDate()}</strong></header>
          <div className="week-day-body">
            {list.map((a) => <button type="button" key={a.id} className={`appt-block s-${a.status.toLowerCase()}`} onClick={() => setOpenId(a.id)}>
              <span className="appt-block-time">{time(a.startsAt)} · {minutes(a)}m</span>
              <span className="appt-block-name">{a.customer.fullName}</span>
              <span className="appt-block-meta">{a.title}{a.assignedUser ? ` · ${shortName(a.assignedUser.fullName)}` : ""}</span>
            </button>)}
            {!past && <button type="button" className="week-add" onClick={() => bookOn(day)} aria-label={`Book on ${d.toLocaleDateString("en-IN", { weekday: "long" })}`}>+ Book</button>}
          </div>
        </section>; })}
    </div>

    {booking && <BookPanel organisationId={orgId} customers={customers} startsAt={booking} onClose={() => setBooking(null)} onBooked={async (when) => { setBooking(null); setWeekStart(startOfWeek(when)); await load(); }} />}
    {opened && <SidePanel title={opened.customer.fullName} onClose={() => setOpenId("")}><div className="side-panel-body">
      <dl className="lead-facts">
        <div><dt>When</dt><dd>{new Date(opened.startsAt).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" })}, {time(opened.startsAt)} ({minutes(opened)} minutes)</dd></div>
        <div><dt>Purpose</dt><dd>{opened.title}</dd></div>
        <div><dt>With</dt><dd>{opened.assignedUser?.fullName ?? "Anyone"}{opened.offShift ? <span className="badge amber" style={{ marginLeft: 8 }}>Off shift</span> : null}</dd></div>
        {opened.branch && <div><dt>Branch</dt><dd>{opened.branch.name}</dd></div>}
        <div><dt>Phone</dt><dd>{opened.customer.phone ?? "—"}</dd></div>
        <div><dt>Status</dt><dd><span className={`badge ${STATUS[opened.status][1]}`}>{STATUS[opened.status][0]}</span></dd></div>
      </dl>
      {(opened.status === "SCHEDULED" || opened.status === "CONFIRMED") && <div className="form-actions">
        {opened.status === "SCHEDULED" && <button className="button secondary" onClick={() => void setStatus(opened.id, "CONFIRMED")}>Confirm</button>}
        <button className="button" onClick={() => void setStatus(opened.id, "COMPLETED")}>Mark completed</button>
        <button className="button secondary" onClick={() => void setStatus(opened.id, "NO_SHOW")}>No-show</button>
        <button className="chip-button danger" onClick={() => { if (confirm("Cancel this appointment?")) void setStatus(opened.id, "CANCELLED"); }}>Cancel</button>
      </div>}
      <Link className="toolbar-link" href={`/customers/view?id=${opened.customer.id}`}>Open customer profile</Link>
    </div></SidePanel>}
  </AppShell>;
}

function BookPanel({ organisationId, customers, startsAt, onClose, onBooked }: { organisationId: string; customers: Customer[]; startsAt: string; onClose: () => void; onBooked: (when: Date) => Promise<void> }) {
  const [form, setForm] = useState({ customerId: customers[0]?.id ?? "", assignedUserId: "", title: "Meeting", startsAt, durationMinutes: 30, reminderMinutesBefore: 1440 });
  const [staff, setStaff] = useState<Staff[]>([]);
  const [team, setTeam] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState<{ message: string; override: Override } | null>(null);
  useEffect(() => { if (!form.customerId && customers[0]) setForm((f) => ({ ...f, customerId: customers[0]!.id })); }, [customers, form.customerId]);
  // Who is on shift and free at the chosen time; refreshed as the time or duration changes.
  useEffect(() => {
    const at = new Date(form.startsAt);
    if (!organisationId || Number.isNaN(at.getTime())) return;
    const timer = setTimeout(() => { api<Staff[]>(`/organisations/${organisationId}/appointments/availability?startsAt=${encodeURIComponent(at.toISOString())}&durationMinutes=${form.durationMinutes}`).then(setStaff).catch(() => setStaff([])); }, 250);
    return () => clearTimeout(timer);
  }, [organisationId, form.startsAt, form.durationMinutes]);
  const teams = useMemo(() => [...new Map(staff.flatMap((s) => s.category ? [[s.category.id, s.category.name] as const] : [])).entries()], [staff]);
  const options = useMemo(() => staff.filter((s) => !team || s.category?.id === team || s.userId === form.assignedUserId).sort((x, y) => staffRank(x) - staffRank(y) || x.fullName.localeCompare(y.fullName)), [staff, team, form.assignedUserId]);
  const chosen = staff.find((s) => s.userId === form.assignedUserId);

  /** Books; a double-booking or off-shift warning can be confirmed with "Book anyway" (overrides add up). */
  async function create(event: FormEvent | null, override: Override = {}) {
    event?.preventDefault(); setBusy(true); setError(""); setWarning(null);
    try {
      await api(`/organisations/${organisationId}/appointments`, { method: "POST", body: JSON.stringify({ ...form, assignedUserId: form.assignedUserId || undefined, startsAt: new Date(form.startsAt).toISOString(), reminderMinutesBefore: form.reminderMinutesBefore < 0 ? null : form.reminderMinutesBefore, ...override }) });
      await onBooked(new Date(form.startsAt));
    } catch (e) {
      const message = e instanceof Error ? e.message : "Unable to book";
      if (/already has an appointment/.test(message)) setWarning({ message, override: { ...override, allowOverlap: true } });
      else if (/not on shift/.test(message)) setWarning({ message, override: { ...override, allowOffShift: true } });
      else setError(message);
    } finally { setBusy(false); }
  }

  return <SidePanel title="Book appointment" onClose={onClose}>
    {customers.length ? <form className="side-panel-body" onSubmit={(e) => void create(e)}>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="field"><label htmlFor="a-customer">Customer</label><select id="a-customer" className="select-control" value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })}>{customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}{c.phone ? ` · ${c.phone}` : ""}</option>)}</select></div>
      <div className="field"><label htmlFor="a-title">Purpose</label><input id="a-title" required maxLength={120} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Meeting, demo, site visit" /></div>
      <div className="field-row">
        <div className="field"><label htmlFor="a-start">Date and time</label><input id="a-start" type="datetime-local" required value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} /></div>
        <div className="field"><label htmlFor="a-dur">Duration</label><select id="a-dur" className="select-control" value={form.durationMinutes} onChange={(e) => setForm({ ...form, durationMinutes: Number(e.target.value) })}>{[15, 30, 45, 60, 90, 120].map((m) => <option key={m} value={m}>{m} minutes</option>)}</select></div>
      </div>
      <div className="field-row">
        {teams.length > 0 && <div className="field"><label htmlFor="a-team">Team</label><select id="a-team" className="select-control" value={team} onChange={(e) => setTeam(e.target.value)}><option value="">All teams</option>{teams.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></div>}
        <div className="field"><label htmlFor="a-with">With</label><select id="a-with" className="select-control" value={form.assignedUserId} onChange={(e) => setForm({ ...form, assignedUserId: e.target.value })}><option value="">Anyone</option>{options.map((s) => <option key={s.userId} value={s.userId}>{s.fullName}{STAFF_NOTE(s)}</option>)}</select></div>
      </div>
      {chosen && (chosen.busy || chosen.shift === "off") && <p className="form-hint" style={{ margin: 0, color: "#b4540a" }}>{chosen.busy ? `${chosen.fullName} already has a booking at this time.` : `This time is outside ${chosen.fullName}'s shifts.`}</p>}
      <div className="field"><label htmlFor="a-rem">Reminder follow-up</label><select id="a-rem" className="select-control" value={form.reminderMinutesBefore} onChange={(e) => setForm({ ...form, reminderMinutesBefore: Number(e.target.value) })}><option value={1440}>1 day before</option><option value={120}>2 hours before</option><option value={60}>1 hour before</option><option value={-1}>No reminder</option></select></div>
      {warning && <div className="form-message" role="alert">{warning.message} <button type="button" className="chip-button" onClick={() => void create(null, warning.override)}>Book anyway</button></div>}
      <p className="form-hint">Write the purpose only. Don&apos;t record sensitive personal details such as health, finances or ID numbers.</p>
      <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Booking…" : "Book"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form> : <div className="side-panel-body"><div className="empty"><strong>Add a customer first</strong><p>Appointments are booked for customers.</p></div></div>}
  </SidePanel>;
}
