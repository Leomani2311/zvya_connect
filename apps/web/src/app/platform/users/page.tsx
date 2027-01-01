"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { Search } from "lucide-react";
import { PlatformShell, StatusBadge, day } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Row = { id: string; email: string; fullName: string; createdAt: string; emailVerifiedAt: string | null; disabledAt: string | null; deletedAt: string | null; organisations: number; mfaEnabled: boolean; locked: boolean; platformAdmin: { superAdmin: boolean; status: string } | null };
type Page = { data: Row[]; nextCursor: string | null };
const FILTERS = [["", "Active"], ["suspended", "Suspended"], ["locked", "Locked"], ["deleted", "Deleted"], ["admins", "Admins"], ["all", "All"]] as const;

const accountStatus = (u: { deletedAt: string | null; disabledAt: string | null; locked?: boolean }) => u.deletedAt ? "deleted" : u.disabledAt ? "suspended" : u.locked ? "locked" : "active";

export default function UsersPage() {
  return <PlatformShell title="Users" eyebrow="Accounts" permission="users.view"><Users /></PlatformShell>;
}

function Users() {
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async (after?: string) => {
    setLoading(true); setError("");
    const params = new URLSearchParams({ ...(status ? { status } : {}), ...(term ? { q: term } : {}), ...(after ? { cursor: after } : {}) });
    try { const page = await api<Page>(`/platform/users?${params}`); setRows((c) => after ? [...c, ...page.data] : page.data); setCursor(page.nextCursor); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load users"); }
    finally { setLoading(false); }
  }, [status, term]);
  useEffect(() => { void load(); }, [load]);

  return <>
    <div className="admin-toolbar">
      <form className="admin-search" role="search" onSubmit={(e: FormEvent) => { e.preventDefault(); setTerm(q.trim()); }}><Search size={15} /><input aria-label="Search users" placeholder="Search by name or email" value={q} onChange={(e) => setQ(e.target.value)} /></form>
      <div className="admin-filters" role="group" aria-label="Status">{FILTERS.map(([value, label]) => <button key={value} className="button secondary" aria-pressed={status === value} onClick={() => setStatus(value)}>{label}</button>)}</div>
    </div>
    {error && <div className="error-box" role="alert">{error}</div>}
    <section className="panel">
      <div className="table-wrap"><table><thead><tr><th>Name</th><th>Status</th><th>Organisations</th><th>Two-step</th><th>Admin</th><th>Joined</th></tr></thead><tbody>
        {rows.map((u) => <tr key={u.id}>
          <td><Link className="text-link" href={`/platform/users/view?id=${u.id}`}><strong>{u.fullName}</strong></Link><div className="muted" style={{ fontSize: 11 }}>{u.email}{u.emailVerifiedAt ? "" : " · not verified"}</div></td>
          <td><StatusBadge status={accountStatus(u)} /></td><td>{u.organisations}</td><td>{u.mfaEnabled ? "On" : "Off"}</td>
          <td>{u.platformAdmin ? <span className="badge blue">{u.platformAdmin.superAdmin ? "Super admin" : "Admin"}</span> : "—"}</td><td>{day(u.createdAt)}</td>
        </tr>)}
      </tbody></table></div>
      {!loading && !rows.length && <p className="panel-description">No users match.</p>}
      {cursor && <button className="button secondary" disabled={loading} style={{ marginTop: 12 }} onClick={() => void load(cursor)}>{loading ? "Loading…" : "Load more"}</button>}
    </section>
  </>;
}
