"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { CalendarClock, CalendarPlus, ChevronLeft, ChevronRight } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Status = "SCHEDULED" | "CONFIRMED" | "COMPLETED" | "NO_SHOW" | "CANCELLED";
type Appointment = { id: string; title: string; startsAt: string; endsAt: string; status: Status; offShift?: boolean; customer: { id: string; fullName: string; phone: string | null }; assignedUser: { id: string; fullName: string } | null; branch: { name: string } | null };
type Customer = { id: string; fullName: string; phone: string | null };
/** A team member's availability for the chosen time (GET /appointments/availability). */
type Staff = { userId: string; fullName: string; category: { id: string; name: string } | null; shift: "on" | "off" | "none"; busy: boolean };
type Override = { allowOverlap?: boolean; allowOffShift?: boolean };
const STAFF_NOTE = (s: Staff) => s.busy ? " — already booked" : s.shift === "on" ? " — on shift" : s.shift === "off" ? " — off shift" : "";
/** Free and on shift first, then free with no schedule, then off shift, then booked. */
const staffRank = (s: Staff) => (s.busy ? 3 : 0) + (s.shift === "off" ? 2 : s.shift === "none" ? 1 : 0);

const STATUS: Record<Status, [string, string]> = { SCHEDULED: ["Scheduled", ""], CONFIRMED: ["Confirmed", "green"], COMPLETED: ["Completed", "green"], NO_SHOW: ["No-show", "amber"], CANCELLED: ["Cancelled", ""] };
const DAY = 24 * 3600 * 1000;
const startOfWeek = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

export default function AppointmentsPage() {
  const orgId = useOrganisationId();
  const [weekStart, setWeekStart] = useState(() => startOfWeek(new Date()));
  const [items, setItems] = useState<Appointment[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [staff, setStaff] = useState<Staff[]>([]);
  const [team, setTeam] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState<{ message: string; override: Override } | null>(null);
  const [form, setForm] = useState(() => { const t = new Date(Date.now() + DAY); t.setMinutes(0, 0, 0); t.setHours(10); return { customerId: "", assignedUserId: "", title: "Consultation", startsAt: localInput(t), durationMinutes: 30, reminderMinutesBefore: 1440 }; });

  const load = useCallback(async () => {
    if (!orgId) return;
    try { setItems(await api<Appointment[]>(`/organisations/${orgId}/appointments?from=${weekStart.toISOString()}&to=${new Date(weekStart.getTime() + 7 * DAY).toISOString()}`)); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load appointments"); }
  }, [orgId, weekStart]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!orgId) return;
    api<{ data: Customer[] }>(`/organisations/${orgId}/customers?limit=100`)
      .then((c) => { setCustomers(c.data); setForm((f) => ({ ...f, customerId: f.customerId || c.data[0]?.id || "" })); })
      .catch((e) => setError(e.message));
  }, [orgId]);
  // Who is on shift and free at the chosen time; refreshed as the time or duration changes.
  useEffect(() => {
    if (!orgId || !showForm || !form.startsAt) return;
    const startsAt = new Date(form.startsAt);
    if (Number.isNaN(startsAt.getTime())) return;
    const timer = setTimeout(() => {
      api<Staff[]>(`/organisations/${orgId}/appointments/availability?startsAt=${encodeURIComponent(startsAt.toISOString())}&durationMinutes=${form.durationMinutes}`)
        .then(setStaff).catch(() => setStaff([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [orgId, showForm, form.startsAt, form.durationMinutes]);
  const teams = useMemo(() => [...new Map(staff.flatMap((s) => s.category ? [[s.category.id, s.category.name] as const] : [])).entries()], [staff]);
  const staffOptions = useMemo(() => staff.filter((s) => !team || s.category?.id === team || s.userId === form.assignedUserId).sort((x, y) => staffRank(x) - staffRank(y) || x.fullName.localeCompare(y.fullName)), [staff, team, form.assignedUserId]);
  const chosen = staff.find((s) => s.userId === form.assignedUserId);

  // Bucket the week's appointments by local day (Map keyed by date string): one pass.
  const days = useMemo(() => {
    const map = new Map<string, Appointment[]>();
    for (let i = 0; i < 7; i++) map.set(new Date(weekStart.getTime() + i * DAY).toDateString(), []);
    for (const a of items) map.get(new Date(a.startsAt).toDateString())?.push(a);
    return [...map.entries()];
  }, [items, weekStart]);
  const counts = useMemo(() => {
    const done = items.filter((a) => a.status === "COMPLETED").length, missed = items.filter((a) => a.status === "NO_SHOW").length;
    return { total: items.filter((a) => a.status !== "CANCELLED").length, done, missed, showRate: done + missed ? Math.round((done / (done + missed)) * 100) : null };
  }, [items]);

  /** Books; a double-booking or off-shift warning can be confirmed with "Book anyway" (overrides add up). */
  async function create(event: FormEvent | null, override: Override = {}) {
    event?.preventDefault(); setBusy(true); setError(""); setWarning(null);
    try {
      await api(`/organisations/${orgId}/appointments`, { method: "POST", body: JSON.stringify({ ...form, assignedUserId: form.assignedUserId || undefined, startsAt: new Date(form.startsAt).toISOString(), reminderMinutesBefore: form.reminderMinutesBefore < 0 ? null : form.reminderMinutesBefore, ...override }) });
      setShowForm(false); setWeekStart(startOfWeek(new Date(form.startsAt))); await load();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Unable to book";
      if (/already has an appointment/.test(message)) setWarning({ message, override: { ...override, allowOverlap: true } });
      else if (/not on shift/.test(message)) setWarning({ message, override: { ...override, allowOffShift: true } });
      else setError(message);
    }
    finally { setBusy(false); }
  }
  async function setStatus(id: string, status: Status) {
    setError("");
    try { await api(`/organisations/${orgId}/appointments/${id}`, { method: "PATCH", body: JSON.stringify({ status }) }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to update"); }
  }

  const range = `${weekStart.toLocaleDateString("en-IN", { day: "numeric", month: "short" })} – ${new Date(weekStart.getTime() + 6 * DAY).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`;
  return <AppShell section="Appointments">
    <div className="page-head"><div><div className="eyebrow">Schedule</div><h1>Appointments</h1><p className="subhead">Book visits and consultations. A reminder follow-up is created automatically, and a missed visit creates a task to rebook.</p></div>
      <button className="button" onClick={() => setShowForm((v) => !v)}><CalendarPlus size={15} /> Book appointment</button></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {showForm && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title" style={{ marginBottom: 14 }}>New appointment</div>
      {customers.length ? <form className="form-grid" onSubmit={(e) => void create(e)}>
        <div className="field"><label htmlFor="a-customer">Customer</label><select id="a-customer" className="select-control" value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })}>{customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}{c.phone ? ` · ${c.phone}` : ""}</option>)}</select></div>
        <div className="field"><label htmlFor="a-title">Purpose</label><input id="a-title" required maxLength={120} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Consultation, Follow-up visit" /></div>
        <div className="field"><label htmlFor="a-start">Date and time</label><input id="a-start" type="datetime-local" required value={form.startsAt} onChange={(e) => setForm({ ...form, startsAt: e.target.value })} /></div>
        <div className="field"><label htmlFor="a-dur">Duration</label><select id="a-dur" className="select-control" value={form.durationMinutes} onChange={(e) => setForm({ ...form, durationMinutes: Number(e.target.value) })}>{[15, 30, 45, 60, 90, 120].map((m) => <option key={m} value={m}>{m} minutes</option>)}</select></div>
        {teams.length > 0 && <div className="field"><label htmlFor="a-team">Team</label><select id="a-team" className="select-control" value={team} onChange={(e) => setTeam(e.target.value)}><option value="">All teams</option>{teams.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></div>}
        <div className="field"><label htmlFor="a-with">With</label><select id="a-with" className="select-control" value={form.assignedUserId} onChange={(e) => setForm({ ...form, assignedUserId: e.target.value })}><option value="">Anyone</option>{staffOptions.map((s) => <option key={s.userId} value={s.userId}>{s.fullName}{STAFF_NOTE(s)}</option>)}</select>
          {chosen && (chosen.busy || chosen.shift === "off") && <span className="form-hint" style={{ margin: 0, color: "var(--warning)" }}>{chosen.busy ? `${chosen.fullName} already has a booking at this time.` : `This time is outside ${chosen.fullName}'s shifts.`}</span>}</div>
        <div className="field"><label htmlFor="a-rem">Reminder task</label><select id="a-rem" className="select-control" value={form.reminderMinutesBefore} onChange={(e) => setForm({ ...form, reminderMinutesBefore: Number(e.target.value) })}><option value={1440}>1 day before</option><option value={120}>2 hours before</option><option value={60}>1 hour before</option><option value={-1}>No reminder</option></select></div>
        {warning && <div className="form-message" role="alert" style={{ gridColumn: "1/-1" }}>{warning.message} <button type="button" className="chip-button" onClick={() => void create(null, warning.override)}>Book anyway</button></div>}
        <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Booking…" : "Book"}</button><button type="button" className="button secondary" onClick={() => setShowForm(false)}>Cancel</button></div>
        <p className="form-hint">Purpose only. Do not record symptoms, diagnoses or treatment details.</p>
      </form> : <p className="muted">Add a customer first.</p>}
    </div>}
    <div className="manage-stat-grid" style={{ gridTemplateColumns: "repeat(3,minmax(0,1fr))", marginBottom: 14 }}>
      <div className="manage-stat"><span>Booked this week</span><strong>{counts.total}</strong></div>
      <div className="manage-stat"><span>Completed / no-show</span><strong>{counts.done} / {counts.missed}</strong></div>
      <div className="manage-stat"><span>Show-up rate</span><strong>{counts.showRate === null ? "—" : `${counts.showRate}%`}</strong></div>
    </div>
    <section className="panel">
      <div className="panel-heading"><div className="panel-title">{range}</div>
        <div className="form-actions" style={{ margin: 0 }}><button className="button secondary" aria-label="Previous week" onClick={() => setWeekStart(new Date(weekStart.getTime() - 7 * DAY))}><ChevronLeft size={14} /></button><button className="button secondary" onClick={() => setWeekStart(startOfWeek(new Date()))}>This week</button><button className="button secondary" aria-label="Next week" onClick={() => setWeekStart(new Date(weekStart.getTime() + 7 * DAY))}><ChevronRight size={14} /></button></div></div>
      {days.map(([day, list]) => <div className="day-group" key={day}>
        <div className="day-title">{new Date(day).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short" })}{new Date(day).toDateString() === new Date().toDateString() ? " · Today" : ""}</div>
        {list.length ? list.map((a) => <div className="appt-row" key={a.id}>
          <div className="appt-time">{new Date(a.startsAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}<div className="person-meta">{Math.round((+new Date(a.endsAt) - +new Date(a.startsAt)) / 60000)} min</div></div>
          <div><div className="person-name">{a.customer.fullName} <span className={`badge ${STATUS[a.status][1]}`} style={{ marginLeft: 6 }}>{STATUS[a.status][0]}</span></div><div className="person-meta">{a.title}{a.assignedUser ? ` · with ${a.assignedUser.fullName}` : ""}{a.customer.phone ? ` · ${a.customer.phone}` : ""}{a.offShift && <span className="badge amber" style={{ marginLeft: 6 }} title="Booked outside this person's shifts">Off shift</span>}</div></div>
          <div className="appt-actions">{(a.status === "SCHEDULED" || a.status === "CONFIRMED") && <>
            {a.status === "SCHEDULED" && <button className="chip-button" onClick={() => void setStatus(a.id, "CONFIRMED")}>Confirm</button>}
            <button className="chip-button" onClick={() => void setStatus(a.id, "COMPLETED")}>Completed</button>
            <button className="chip-button" onClick={() => void setStatus(a.id, "NO_SHOW")}>No-show</button>
            <button className="chip-button" onClick={() => void setStatus(a.id, "CANCELLED")}>Cancel</button>
          </>}</div>
        </div>) : <div className="person-meta" style={{ padding: "4px 0 6px" }}>No appointments</div>}
      </div>)}
      {!items.length && <div className="empty"><div className="empty-icon"><CalendarClock size={17} /></div><strong>Nothing booked this week</strong></div>}
    </section>
  </AppShell>;
}
