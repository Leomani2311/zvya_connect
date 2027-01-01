"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Metric, PlatformShell, StatusBadge, actionLabel, day, rupees, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

// A limited admin (scoped) gets only their organisations and members; the platform-wide parts are null.
type Overview = {
  scoped?: true;
  tenants: { total: number; active: number; suspended: number; newLast30Days: number };
  users: { total: number; suspended: number; locked: number; activeLast30Days: number | null };
  sessions: { active: number } | null;
  signIns: { last24Hours: number; failedLast24Hours: number } | null;
  revenue: { monthlyListPricePaise: number; payingOrganisations: number } | null;
  jobs: { pending: number; failing: number; stuckMinutes: number | null } | null;
  alerts: Array<{ level: "warning" | "danger"; message: string }>;
  recentActivity: Array<{ id: string; action: string; targetType: string; createdAt: string; actor: { fullName: string; email: string } | null }>;
  newestOrganisations: Array<{ id: string; name: string; status: string; createdAt: string; plan: { name: string } | null }>;
};

export default function PlatformOverviewPage() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api<Overview>("/platform/dashboard").then(setData).catch((e) => setError(e instanceof Error ? e.message : "Could not load the overview")); }, []);

  return <PlatformShell title="Platform overview" eyebrow="Zyva Connect">
    {error && <div className="error-box" role="alert">{error}</div>}
    {!data ? !error && <div className="panel" role="status">Loading overview…</div> : <>
      {data.alerts.length > 0 && <section className="panel admin-alerts" aria-label="Needs attention">{data.alerts.map((a, i) => <p key={i} className={a.level === "danger" ? "error-box" : "onb-notice"}>{a.message}</p>)}</section>}
      <section className="metric-grid" aria-label="Platform metrics">
        <Metric label="Organisations" value={data.tenants.total.toLocaleString()} note={`${data.tenants.active} active · ${data.tenants.suspended} suspended · ${data.tenants.newLast30Days} new in 30 days`} />
        {data.revenue && <Metric label="Monthly list price" value={rupees(data.revenue.monthlyListPricePaise)} note={`${data.revenue.payingOrganisations} organisations on paid plans · not yet invoiced`} />}
        <Metric label={data.scoped ? "Members" : "User accounts"} value={data.users.total.toLocaleString()} note={`${data.users.activeLast30Days === null ? `${data.users.suspended} suspended` : `${data.users.activeLast30Days} active in 30 days`} · ${data.users.locked} locked`} />
        {data.signIns && data.sessions && <Metric label="Sign-ins today" value={data.signIns.last24Hours.toLocaleString()} note={`${data.signIns.failedLast24Hours} failed · ${data.sessions.active} active sessions`} />}
      </section>
      <section className="content-grid">
        <div className="panel">
          <div className="panel-heading"><div><div className="panel-title">Newest organisations</div><div className="panel-description">{data.scoped ? "The organisations you work with" : "Recent workspaces across the platform"}</div></div><Link className="text-link" href="/platform/organisations" style={{ fontSize: 12 }}>All organisations</Link></div>
          {data.newestOrganisations.length ? <div className="table-wrap"><table><thead><tr><th>Organisation</th><th>Status</th><th>Plan</th><th>Created</th></tr></thead><tbody>
            {data.newestOrganisations.map((o) => <tr key={o.id}><td><Link className="text-link" href={`/platform/organisations/view?id=${o.id}`}>{o.name}</Link></td><td><StatusBadge status={o.status} /></td><td>{o.plan?.name ?? "No plan"}</td><td>{day(o.createdAt)}</td></tr>)}
          </tbody></table></div> : <p className="panel-description">No organisations yet.</p>}
        </div>
        {!data.scoped && <div className="panel">
          <div className="panel-heading"><div><div className="panel-title">Recent admin activity</div><div className="panel-description">From the platform audit log</div></div><Link className="text-link" href="/platform/audit" style={{ fontSize: 12 }}>Audit log</Link></div>
          {data.recentActivity.length ? <div className="activity-list">{data.recentActivity.map((a) => <div className="activity-item" key={a.id}><div><div className="activity-text">{actionLabel(a.action)}</div><div className="activity-time">{a.actor?.fullName ?? "System"} · {when(a.createdAt)}</div></div></div>)}</div> : <p className="panel-description">No admin activity yet.</p>}
        </div>}
      </section>
      {data.scoped && <p className="panel-description">You work with a limited set of organisations, so platform-wide figures are not shown.</p>}
      {data.jobs && <section className="panel"><div className="panel-title">Background jobs</div><p className="panel-description">{data.jobs.pending} pending · {data.jobs.failing} failing{data.jobs.stuckMinutes === null ? "" : ` · oldest unpublished ${data.jobs.stuckMinutes} min`}</p></section>}
    </>}
  </PlatformShell>;
}
