"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight, Blocks, CalendarClock, ChartNoAxesCombined, ContactRound, Megaphone, MessageCircleMore, Plus, Target, UsersRound, Zap } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";
import { moduleOn, useWorkspace } from "@/lib/workspace";

/** Shortcuts on the dashboard; each shows only while its module is on. */
const SHORTCUTS = [
  { label: "Add an enquiry", href: "/leads", icon: Target },
  { label: "Book an appointment", href: "/appointments", icon: CalendarClock, module: "appointments" },
  { label: "Start a campaign", href: "/campaigns", icon: Megaphone, module: "marketing" },
  { label: "See reports", href: "/reports", icon: ChartNoAxesCombined, module: "reports" },
];

type Customer = { id: string; fullName: string; phone: string | null; source: string | null; status: string; createdAt: string };
type Page<T> = { data: T[]; nextCursor: string | null };
type Task = { id: string; title: string; dueAt: string; status: string };
type DashboardStats = { customers: number; openLeads: number; openTasks: number; overdueTasks: number };

export default function DashboardPage() {
  const orgId = useOrganisationId();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const workspace = useWorkspace(orgId);
  const templated = Boolean(workspace?.templated);
  const waiting = workspace?.workflows.filter((w) => w.kind === "AUTOMATION" && w.status === "PENDING_APPROVAL").length ?? 0;
  const modulesOn = workspace?.modules.filter((m) => m.status === "ENABLED").length ?? 0;

  useEffect(() => {
    if (!orgId) return;
    Promise.all([
      api<Page<Customer>>(`/organisations/${orgId}/customers?limit=5`),
      api<Page<Task>>(`/organisations/${orgId}/tasks?status=OPEN&limit=5`),
      api<DashboardStats>(`/organisations/${orgId}/analytics/dashboard`),
    ]).then(([customerPage, taskPage, dashboard]) => { setCustomers(customerPage.data); setTasks(taskPage.data); setStats(dashboard); })
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load your workspace"))
      .finally(() => setLoading(false));
  }, [orgId]);

  return <AppShell><div className="page-head"><div><div className="eyebrow">Workspace snapshot</div><h1>Good to have you here</h1><p className="subhead">A clear view of your customer relationships and the next steps for your team.</p></div><Link className="button" href="/customers"><Plus size={15} /> Add customer</Link></div>
    {error && <div className="error-box" role="alert">{error}</div>}
    {templated && waiting > 0 && <div className="panel setup-strip">
      <span className="onb-option-icon"><Zap size={16} /></span>
      <span className="onb-option-text"><strong>Finish setting up</strong><small>{waiting} workflow{waiting === 1 ? " from your template is" : "s from your template are"} waiting for approval. They stay off until you approve them.</small></span>
      <Link className="button secondary" href="/settings/modules">Review</Link>
    </div>}
    <nav className="quick-links" aria-label="Shortcuts">{SHORTCUTS.filter((s) => !s.module || moduleOn(workspace, s.module)).map(({ label, href, icon: Icon }) => <Link key={href} href={href}><Icon size={14} />{label}</Link>)}</nav>
    <section className="metric-grid" aria-label="Workspace metrics">
      <Metric icon={<UsersRound size={15} />} label="Customers" value={loading ? null : String(stats?.customers ?? 0)} note="In your workspace" />
      <Metric icon={<ContactRound size={15} />} label="Open leads" value={loading ? null : String(stats?.openLeads ?? 0)} note="Across all pipeline stages" />
      <Metric icon={<CalendarClock size={15} />} label="Open follow-ups" value={loading ? null : String(stats?.openTasks ?? 0)} note={`${stats?.overdueTasks ?? 0} overdue`} />
      {templated
        ? <Metric icon={<Blocks size={15} />} label="Modules on" value={String(modulesOn)} note={workspace?.profile ? `${workspace.profile.template.name} template` : "In your workspace"} />
        : <Metric icon={<MessageCircleMore size={15} />} label="Channels connected" value="0" note="Connect official channels in a later release" />}
    </section>
    <section className="content-grid">
      <div className="panel"><div className="panel-heading"><div><div className="panel-title">Recent customers</div><div className="panel-description">Your latest customer records</div></div><Link className="text-link" href="/customers" style={{ fontSize: 12 }}>View directory <ArrowRight size={13} style={{ verticalAlign: "middle" }} /></Link></div>
        {loading ? <SkeletonRows label="Loading customer records" /> : customers.length ? <div className="table-wrap"><table><thead><tr><th>Customer</th><th>Source</th><th>Status</th><th>Added</th></tr></thead><tbody>{customers.map((customer) => <tr key={customer.id}><td><div className="person-cell"><span className="person-dot">{customer.fullName.split(" ").map((part) => part[0]).slice(0, 2).join("").toUpperCase()}</span><span><span className="person-name">{customer.fullName}</span><span className="person-meta" style={{ display: "block" }}>{customer.phone || "No phone added"}</span></span></div></td><td>{customer.source ?? "—"}</td><td><span className="badge green">{customer.status.toLowerCase()}</span></td><td>{new Date(customer.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</td></tr>)}</tbody></table></div> : <EmptyState title="Your customer list starts here" text="Add a customer or capture a new enquiry to begin building your workspace." link="/customers" action="Add your first customer" />}
      </div>
      <div className="panel"><div className="panel-heading"><div><div className="panel-title">Follow-up queue</div><div className="panel-description">The next actions for your team</div></div><Link className="text-link" href="/tasks" style={{ fontSize: 12 }}>View tasks</Link></div>
        {loading ? <SkeletonRows label="Loading follow-ups" /> : tasks.length ? <div className="activity-list">{tasks.slice(0, 5).map((task) => <div className="activity-item" key={task.id}><div className="activity-icon"><CalendarClock size={14} /></div><div><div className="activity-text">{task.title}</div><div className="activity-time">Due {new Date(task.dueAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div></div></div>)}</div> : <EmptyState title="Nothing due right now" text="Create a follow-up on a lead or customer so your team knows what to do next." link="/tasks" action="Open follow-ups" />}
      </div>
    </section>
  </AppShell>;
}

function Metric({ icon, label, value, note }: { icon: ReactNode; label: string; value: string | null; note: string }) {
  return <div className="metric-card"><div className="metric-label"><span>{label}</span><span>{icon}</span></div><div className="metric-value">{value ?? <span className="skeleton" style={{ width: 64, height: 30 }} aria-label="Loading" />}</div><div className="metric-note">{note}</div></div>;
}
function EmptyState({ title, text, link, action }: { title: string; text: string; link: string; action: string }) {
  return <div className="empty"><div className="empty-icon"><Plus size={18} /></div><strong>{title}</strong><p>{text}</p><Link className="button secondary" href={link}>{action}</Link></div>;
}
function SkeletonRows({ label }: { label: string }) {
  return <div role="status" aria-label={label}>{[0, 1, 2, 3].map((i) => <div className="skeleton-row" key={i}><span className="skeleton" style={{ width: 32, height: 32, borderRadius: 10 }} /><span style={{ flex: 1, display: "grid", gap: 6 }}><span className="skeleton" style={{ width: `${70 - i * 8}%`, height: 11 }} /><span className="skeleton" style={{ width: `${40 - i * 4}%`, height: 9 }} /></span></div>)}</div>;
}
