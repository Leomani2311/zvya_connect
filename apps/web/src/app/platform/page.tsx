"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";

type AdminMe = { user: { fullName: string; email: string }; superAdmin: boolean; permissions: string[] };
type Overview = {
  tenants: { total: number; active: number; suspended: number; newLast30Days: number };
  users: { total: number; suspended: number; locked: number; activeLast30Days: number };
  sessions: { active: number };
  signIns: { last24Hours: number; failedLast24Hours: number };
  jobs: { pending: number; failing: number; stuckMinutes: number | null };
  alerts: Array<{ level: string; message: string }>;
  newestOrganisations: Array<{ id: string; name: string; status: string; createdAt: string; plan: { name: string } | null }>;
};

export default function PlatformPage() {
  const router = useRouter();
  const [admin, setAdmin] = useState<AdminMe | null>(null);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let active = true;
    Promise.all([api<AdminMe>("/platform/auth/me"), api<Overview>("/platform/dashboard")])
      .then(([me, overview]) => { if (active) { setAdmin(me); setData(overview); } })
      .catch((e) => { if (active) { setError(e instanceof Error ? e.message : "Unable to load the platform dashboard"); } })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, []);

  async function signOut() {
    await api("/platform/auth/logout", { method: "POST" }).catch(() => undefined);
    router.replace("/platform-login");
  }

  return <main style={{ minHeight: "100vh", padding: "32px clamp(18px, 5vw, 72px)", background: "var(--page, #f5f8fc)" }}>
    <header className="page-head" style={{ alignItems: "center" }}>
      <div><div className="eyebrow">Zyva Connect · Platform</div><h1>Superadmin overview</h1><p>{admin ? `Signed in as ${admin.user.fullName} (${admin.user.email})` : "Platform-wide organisations and system activity"}</p></div>
      <div style={{ display: "flex", gap: 8 }}>
        {admin?.permissions.includes("templates.manage") && <Link className="button secondary" href="/platform/templates">Business templates</Link>}
        <button className="button secondary" onClick={() => void signOut()}>Sign out</button>
      </div>
    </header>

    {busy && <div className="panel" role="status">Loading platform overview…</div>}
    {error && <div className="panel" role="alert"><h2>Could not load platform data</h2><p>{error}</p><button className="button secondary" onClick={() => router.replace("/platform-login")}>Return to platform sign in</button></div>}
    {data && <>
      {data.alerts.length > 0 && <section className="panel" aria-label="Platform alerts"><div className="panel-heading"><div className="panel-title">Needs attention</div></div>{data.alerts.map((alert, i) => <p key={i}>{alert.message}</p>)}</section>}
      <section className="metric-grid" aria-label="Platform metrics">
        <Metric label="Organisations" value={data.tenants.total} note={`${data.tenants.active} active · ${data.tenants.newLast30Days} new in 30 days`} />
        <Metric label="User accounts" value={data.users.total} note={`${data.users.activeLast30Days} active in 30 days`} />
        <Metric label="Active sessions" value={data.sessions.active} note={`${data.users.locked} accounts locked`} />
        <Metric label="Sign-ins today" value={data.signIns.last24Hours} note={`${data.signIns.failedLast24Hours} failed`} />
      </section>
      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Newest organisations</div><div className="panel-description">Recent workspaces across the platform</div></div></div>
        {data.newestOrganisations.length ? <div className="table-wrap"><table><thead><tr><th>Organisation</th><th>Status</th><th>Plan</th><th>Created</th></tr></thead><tbody>
          {data.newestOrganisations.map((org) => <tr key={org.id}><td>{org.name}</td><td>{org.status}</td><td>{org.plan?.name ?? "No plan"}</td><td>{new Date(org.createdAt).toLocaleDateString()}</td></tr>)}
        </tbody></table></div> : <p>No organisations yet.</p>}
      </section>
      <section className="panel"><div className="panel-title">Background jobs</div><p>{data.jobs.pending} pending · {data.jobs.failing} failing{data.jobs.stuckMinutes === null ? "" : ` · oldest unpublished ${data.jobs.stuckMinutes} minutes`}</p></section>
    </>}
  </main>;
}

function Metric({ label, value, note }: { label: string; value: number; note: string }) {
  return <article className="metric-card"><div className="metric-label">{label}</div><div className="metric-value">{value.toLocaleString()}</div><div className="metric-note">{note}</div></article>;
}
