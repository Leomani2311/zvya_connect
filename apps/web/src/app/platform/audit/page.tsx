"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Search } from "lucide-react";
import { PlatformShell, StatusBadge, actionLabel, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

type AuditRow = { id: string; action: string; targetType: string; targetId: string | null; tenantId: string | null; ipAddress: string | null; createdAt: string; metadata: unknown; actor: { fullName: string; email: string } | null };
type LoginRow = { id: string; email: string; success: boolean; reason: string | null; platform: boolean; ipAddress: string | null; userAgent: string | null; createdAt: string };
type Page<T> = { data: T[]; nextCursor: string | null };

export default function AuditPage() {
  const [tab, setTab] = useState<"audit" | "logins">("audit");
  return <PlatformShell title="Audit & sign-ins" eyebrow="Security" permission="audit.view">
    <nav className="admin-tabs" role="tablist">{([["audit", "Platform audit log"], ["logins", "Sign-in history"]] as const).map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>{l}</button>)}</nav>
    {tab === "audit" ? <Audit /> : <Logins />}
  </PlatformShell>;
}

function usePaged<T>(path: (cursor?: string) => string) {
  const [rows, setRows] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async (after?: string) => {
    setLoading(true); setError("");
    try { const page = await api<Page<T>>(path(after)); setRows((c) => after ? [...c, ...page.data] : page.data); setCursor(page.nextCursor); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load"); }
    finally { setLoading(false); }
  }, [path]);
  useEffect(() => { void load(); }, [load]);
  const more = cursor && <button className="button secondary" disabled={loading} style={{ marginTop: 12 }} onClick={() => void load(cursor)}>{loading ? "Loading…" : "Load more"}</button>;
  return { rows, loading, error, more };
}

function Audit() {
  const [q, setQ] = useState("");
  const [action, setAction] = useState("");
  const path = useCallback((cursor?: string) => `/platform/audit?${new URLSearchParams({ ...(action ? { action } : {}), ...(cursor ? { cursor } : {}) })}`, [action]);
  const { rows, loading, error, more } = usePaged<AuditRow>(path);
  return <>
    <div className="admin-toolbar"><form className="admin-search" role="search" onSubmit={(e: FormEvent) => { e.preventDefault(); setAction(q.trim() ? (q.trim().startsWith("platform.") ? q.trim() : `platform.${q.trim().replace(/ /g, "_")}`) : ""); }}>
      <Search size={15} /><input aria-label="Filter by action" placeholder="Action starts with, e.g. organisation or admin" value={q} onChange={(e) => setQ(e.target.value)} /></form></div>
    {error && <div className="error-box" role="alert">{error}</div>}
    <section className="panel"><p className="panel-description">Append-only: entries can't be changed or deleted. Details hold field names and reasons, never customer content.</p>
      <div className="table-wrap"><table><thead><tr><th>When</th><th>Admin</th><th>Action</th><th>Target</th><th>Details</th><th>IP</th></tr></thead><tbody>
        {rows.map((r) => <tr key={r.id}><td style={{ whiteSpace: "nowrap" }}>{when(r.createdAt)}</td><td>{r.actor?.fullName ?? "System"}</td><td>{actionLabel(r.action)}</td><td className="muted">{r.targetType}</td>
          <td className="muted audit-meta" title={r.metadata ? JSON.stringify(r.metadata) : undefined}>{r.metadata ? JSON.stringify(r.metadata) : ""}</td><td className="muted">{r.ipAddress ?? ""}</td></tr>)}
      </tbody></table></div>
      {!loading && !rows.length && <p className="panel-description">No entries match.</p>}{more}
    </section>
  </>;
}

function Logins() {
  const [filter, setFilter] = useState<"" | "false" | "platform">("");
  const [q, setQ] = useState("");
  const [email, setEmail] = useState("");
  const path = useCallback((cursor?: string) => `/platform/logins?${new URLSearchParams({ ...(filter === "false" ? { success: "false" } : filter === "platform" ? { platform: "true" } : {}), ...(email ? { email } : {}), ...(cursor ? { cursor } : {}) })}`, [filter, email]);
  const { rows, loading, error, more } = usePaged<LoginRow>(path);
  return <>
    <div className="admin-toolbar">
      <form className="admin-search" role="search" onSubmit={(e: FormEvent) => { e.preventDefault(); setEmail(q.trim()); }}><Search size={15} /><input aria-label="Filter by email" placeholder="Email contains" value={q} onChange={(e) => setQ(e.target.value)} /></form>
      <div className="admin-filters" role="group">{([["", "All"], ["false", "Failed"], ["platform", "Admin console"]] as const).map(([v, l]) => <button key={v} className="button secondary" aria-pressed={filter === v} onClick={() => setFilter(v)}>{l}</button>)}</div>
    </div>
    {error && <div className="error-box" role="alert">{error}</div>}
    <section className="panel"><div className="table-wrap"><table><thead><tr><th>When</th><th>Email</th><th>Result</th><th>Where</th><th>IP</th></tr></thead><tbody>
      {rows.map((r) => <tr key={r.id}><td style={{ whiteSpace: "nowrap" }}>{when(r.createdAt)}</td><td>{r.email}</td><td><StatusBadge status={r.success ? "success" : "failed"} />{r.reason ? <span className="muted"> · {r.reason.replace(/_/g, " ")}</span> : null}</td><td>{r.platform ? "Admin console" : "Workspace"}</td><td className="muted">{r.ipAddress ?? ""}</td></tr>)}
    </tbody></table></div>
      {!loading && !rows.length && <p className="panel-description">No sign-ins match.</p>}{more}
    </section>
  </>;
}
