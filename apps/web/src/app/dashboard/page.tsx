"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowRight, CalendarClock, CalendarPlus, ChartNoAxesCombined, CheckCircle2, Clock, Megaphone, PhoneCall, UserRoundPlus, Zap } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";
import { moduleOn, useWorkspace } from "@/lib/workspace";

/** Shortcuts; each shows only while its module is on. */
const SHORTCUTS = [
  { label: "New enquiry", href: "/leads", icon: PhoneCall },
  { label: "Add customer", href: "/customers", icon: UserRoundPlus },
  { label: "Book appointment", href: "/appointments", icon: CalendarPlus, module: "appointments" },
  { label: "Start a campaign", href: "/campaigns", icon: Megaphone, module: "marketing" },
  { label: "Insights", href: "/reports", icon: ChartNoAxesCombined, module: "reports" },
];

type Waiting = { id: string; source: string; createdAt: string; customer: { id: string; fullName: string }; assignedUser: { fullName: string } | null };
type Stats = { customers: number; openLeads: number; openTasks: number; overdueTasks: number; waitingFirstContact: number; waiting: Waiting[] };
type Task = { id: string; title: string; dueAt: string; status: string; customer: { id: string; fullName: string } | null };
type Appointment = { id: string; title: string; startsAt: string; status: string; customer: { id: string; fullName: string }; assignedUser: { fullName: string } | null };
type Page<T> = { data: T[]; nextCursor: string | null };

const num = (n: number) => n.toLocaleString("en-IN");
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
function waited(iso: string) {
  const h = Math.round((Date.now() - new Date(iso).getTime()) / 3600_000);
  return h < 1 ? "under an hour" : h < 48 ? `${h}h` : `${Math.round(h / 24)} days`;
}
function due(iso: string) {
  const d = new Date(iso), now = new Date();
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
  const label = days === 0 ? `Today, ${time(iso)}` : days === 1 ? `Tomorrow, ${time(iso)}` : days === -1 ? "Yesterday" : days < 0 ? `${-days} days ago` : d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  return { label, overdue: d < now };
}

export default function DashboardPage() {
  const orgId = useOrganisationId();
  const workspace = useWorkspace(orgId);
  const [stats, setStats] = useState<Stats | null>(null);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [today, setToday] = useState<Appointment[] | null>(null);
  const [error, setError] = useState("");
  const showAppointments = moduleOn(workspace, "appointments");
  const waitingApprovals = workspace?.workflows.filter((w) => w.kind === "AUTOMATION" && w.status === "PENDING_APPROVAL").length ?? 0;

  useEffect(() => {
    if (!orgId) return;
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const end = new Date(start.getTime() + 86_400_000);
    Promise.all([
      api<Stats>(`/organisations/${orgId}/analytics/dashboard`),
      api<Page<Task>>(`/organisations/${orgId}/tasks?status=OPEN&limit=6`),
      api<Appointment[]>(`/organisations/${orgId}/appointments?from=${start.toISOString()}&to=${end.toISOString()}`).catch(() => [] as Appointment[]),
    ]).then(([s, t, a]) => { setStats(s); setTasks(t.data); setToday(a.filter((x) => x.status !== "CANCELLED").sort((x, y) => +new Date(x.startsAt) - +new Date(y.startsAt))); })
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load your workspace"));
  }, [orgId]);

  const dateLine = new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" });
  return <AppShell>
    <div className="page-head"><div><h1>Overview</h1><p>{dateLine}</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
    {waitingApprovals > 0 && <div className="panel setup-strip">
      <span className="onb-option-icon"><Zap size={16} /></span>
      <span className="onb-option-text"><strong>Finish setting up</strong><small>{waitingApprovals} workflow{waitingApprovals === 1 ? " from your template is" : "s from your template are"} waiting for approval. They stay off until you approve them.</small></span>
      <Link className="button secondary" href="/settings/modules">Review</Link>
    </div>}
    <nav className="quick-links" aria-label="Shortcuts">{SHORTCUTS.filter((s) => !s.module || moduleOn(workspace, s.module)).map(({ label, href, icon: Icon }) => <Link key={label} href={href}><Icon size={14} />{label}</Link>)}</nav>

    <section className="metric-grid" aria-label="Today at a glance">
      <Metric label="Waiting for first contact" value={stats && num(stats.waitingFirstContact)} note="Open leads nobody has acted on" tone={stats?.waitingFirstContact ? "warn" : undefined} href="/leads" />
      <Metric label="Open leads" value={stats && num(stats.openLeads)} note={stats ? `${num(stats.customers)} customers in total` : ""} href="/leads" />
      <Metric label="Follow-ups overdue" value={stats && num(stats.overdueTasks)} note={stats ? `${num(stats.openTasks)} open` : ""} tone={stats?.overdueTasks ? "warn" : undefined} href="/tasks" />
      {showAppointments
        ? <Metric label="Appointments today" value={today && num(today.length)} note={today?.[0] ? `Next at ${time(today.find((a) => new Date(a.startsAt) > new Date())?.startsAt ?? today[0].startsAt)}` : "Nothing booked"} href="/appointments" />
        : <Metric label="Customers" value={stats && num(stats.customers)} note="In your workspace" href="/customers" />}
    </section>

    <div className="overview-grid">
      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Needs a first contact</div><div className="panel-description">Recent enquiries nobody has called, messaged or moved yet. Longest wait first.</div></div><Link className="toolbar-link" href="/leads">All leads <ArrowRight size={13} /></Link></div>
        {!stats ? <Skeleton /> : stats.waiting.length ? <ul className="plain-list">{stats.waiting.map((w) => <li key={w.id}>
          <span className="mini-avatar">{initials(w.customer.fullName)}</span>
          <span className="plain-main"><Link href={`/customers/view?id=${w.customer.id}`} className="plain-title">{w.customer.fullName}</Link><span className="plain-meta">{w.source} · {w.assignedUser?.fullName ?? "No owner"}</span></span>
          <span className="contact-time waiting"><Clock size={12} />{waited(w.createdAt)}</span>
        </li>)}</ul> : <Empty icon={<CheckCircle2 size={18} />} title="Everyone has been contacted" text="New enquiries that are waiting show here." />}
      </section>

      {showAppointments && <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Today&apos;s schedule</div><div className="panel-description">{today ? `${today.length} appointment${today.length === 1 ? "" : "s"}` : "Loading"}</div></div><Link className="toolbar-link" href="/appointments">Calendar <ArrowRight size={13} /></Link></div>
        {!today ? <Skeleton /> : today.length ? <ul className="timeline">{today.map((a) => <li key={a.id} className={new Date(a.startsAt) < new Date() ? "past" : ""}>
          <span className="timeline-time">{time(a.startsAt)}</span>
          <span className="plain-main"><span className="plain-title">{a.customer.fullName}</span><span className="plain-meta">{a.title}{a.assignedUser ? ` · ${a.assignedUser.fullName}` : ""}</span></span>
        </li>)}</ul> : <Empty icon={<CalendarClock size={18} />} title="A clear day" text="Nothing booked for today." />}
      </section>}

      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Follow-ups</div><div className="panel-description">Due soonest first</div></div><Link className="toolbar-link" href="/tasks">All follow-ups <ArrowRight size={13} /></Link></div>
        {!tasks ? <Skeleton /> : tasks.length ? <ul className="plain-list">{tasks.map((t) => { const d = due(t.dueAt); return <li key={t.id}>
          <span className={`due-dot ${d.overdue ? "late" : ""}`} aria-hidden />
          <span className="plain-main"><span className="plain-title">{t.title}</span><span className="plain-meta">{t.customer?.fullName ?? "Linked lead"}</span></span>
          <span className={`plain-side ${d.overdue ? "late" : ""}`}>{d.label}</span>
        </li>; })}</ul> : <Empty icon={<CheckCircle2 size={18} />} title="Nothing due" text="Follow-ups you add to leads and customers show here." />}
      </section>
    </div>
  </AppShell>;
}

const initials = (name: string) => name.split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase();

function Metric({ label, value, note, tone, href }: { label: string; value: string | null | undefined | false; note: string; tone?: "warn"; href: string }) {
  return <Link href={href} className={`metric-card metric-link ${tone ?? ""}`}>
    <div className="metric-label">{label}</div>
    <div className="metric-value">{value || value === "0" ? value : <span className="skeleton" style={{ width: 56, height: 28, display: "inline-block" }} aria-label="Loading" />}</div>
    <div className="metric-note">{note}</div>
  </Link>;
}
function Empty({ icon, title, text }: { icon: React.ReactNode; title: string; text: string }) {
  return <div className="empty compact"><div className="empty-icon">{icon}</div><strong>{title}</strong><p>{text}</p></div>;
}
function Skeleton() {
  return <div role="status" aria-label="Loading">{[0, 1, 2, 3].map((i) => <div className="skeleton-row" key={i}><span className="skeleton" style={{ width: 28, height: 28, borderRadius: 8 }} /><span style={{ flex: 1, display: "grid", gap: 6 }}><span className="skeleton" style={{ width: `${70 - i * 8}%`, height: 11 }} /><span className="skeleton" style={{ width: `${40 - i * 4}%`, height: 9 }} /></span></div>)}</div>;
}
