"use client";

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Metric, PlatformShell, StatusBadge, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Health = {
  status: "ok" | "degraded"; checkedAt: string;
  database: { reachable: boolean; latencyMs: number }; security: { problems: string[] };
  jobs: { pending: number; unpublished: number; failing: number; completedLast24Hours: number; stuckMinutes: number | null } | null;
  process: { uptimeSeconds: number; rssMb: number; heapUsedMb: number; node: string; environment: string };
  adminConsole: { emailDomain: string | null; ipAllowList: boolean; idleMinutes: number; sessionHours: number };
};

export default function HealthPage() {
  const [data, setData] = useState<Health | null>(null);
  const [error, setError] = useState("");
  const load = () => api<Health>("/platform/health").then((h) => { setData(h); setError(""); }).catch((e) => setError(e instanceof Error ? e.message : "Could not load health"));
  useEffect(() => { void load(); }, []);
  return <PlatformShell title="System health" eyebrow="Operations" permission="system.view" actions={<button className="button secondary" onClick={() => void load()}><RefreshCw size={14} /> Check again</button>}>
    {error && <div className="error-box" role="alert">{error}</div>}
    {data && <>
      <section className="panel" style={{ marginBottom: 16 }}><div className="panel-title">Overall <StatusBadge status={data.status} /></div><p className="panel-description">Checked {when(data.checkedAt)} · {data.process.environment} · Node {data.process.node}</p></section>
      <section className="metric-grid">
        <Metric label="Database" value={data.database.reachable ? `${data.database.latencyMs} ms` : "Unreachable"} note="Round trip from the API" />
        <Metric label="Jobs pending" value={String(data.jobs?.pending ?? "—")} note={`${data.jobs?.failing ?? 0} failing · ${data.jobs?.completedLast24Hours ?? 0} done in 24 h`} />
        <Metric label="API memory" value={`${data.process.rssMb} MB`} note={`${data.process.heapUsedMb} MB heap · up ${Math.round(data.process.uptimeSeconds / 3600)} h`} />
        <Metric label="Admin sessions" value={`${data.adminConsole.idleMinutes} min idle`} note={`${data.adminConsole.sessionHours} h maximum · IP allow-list ${data.adminConsole.ipAllowList ? "on" : "off"}`} />
      </section>
      <section className="panel"><div className="panel-title">Database security checks</div>
        {data.security.problems.length ? <ul className="error-box" style={{ paddingLeft: 28 }}>{data.security.problems.map((p) => <li key={p}>{p}</li>)}</ul> : <p className="form-message success">Row-level security, append-only audit and role checks all pass.</p>}
      </section>
    </>}
  </PlatformShell>;
}
