"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { PlatformShell, StatusBadge, day, usePlatformAdmin, useNotice } from "@/components/platform-shell";
import { api } from "@/lib/api";

type AdminRow = { id: string; userId: string; email: string; fullName: string; superAdmin: boolean; status: "ACTIVE" | "SUSPENDED"; role: { id: string; name: string } | null; createdAt: string; mfaEnabled: boolean; blockedBy: string | null };
type Role = { id: string; name: string; description: string | null; permissions: string[]; adminCount: number };
type Overview = { domain: string | null; admins: AdminRow[]; roles: Role[]; permissionCatalog: Array<{ key: string; label: string; description: string }> };

export default function TeamPage() {
  return <PlatformShell title="Admin team" eyebrow="Platform administration" permission="super"><Team /></PlatformShell>;
}

function Team() {
  const me = usePlatformAdmin();
  const [data, setData] = useState<Overview | null>(null);
  const [adding, setAdding] = useState(false);
  const { run, banner } = useNotice();
  const load = useCallback(async () => setData(await api<Overview>("/platform/admins")), []);
  useEffect(() => { void load().catch(() => undefined); }, [load]);

  const change = (a: AdminRow, body: Record<string, unknown>, done: string) => run(async () => { await api(`/platform/admins/${a.id}`, { method: "PATCH", body: JSON.stringify(body) }); await load(); }, done);

  if (!data) return <div className="panel" role="status">Loading the admin team…</div>;
  return <>
    {banner}
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-heading">
        <div><div className="panel-title">Admins</div><div className="panel-description">Only accounts on {data.domain ? <strong>@{data.domain}</strong> : "the admin domain"} can use the console, and two-step verification is always required. There is always at least one active super admin.</div></div>
        <button className="button" onClick={() => setAdding(!adding)}><Plus size={15} /> Add admin</button>
      </div>
      {adding && <AddAdmin roles={data.roles} domain={data.domain} onAdd={(body) => run(async () => { await api("/platform/admins", { method: "POST", body: JSON.stringify(body) }); setAdding(false); await load(); }, "Admin added.")} />}
      <div className="table-wrap"><table><thead><tr><th>Admin</th><th>Access</th><th>Status</th><th>Two-step</th><th>Added</th><th /></tr></thead><tbody>
        {data.admins.map((a) => {
          const self = a.userId === me?.user.id;
          return <tr key={a.id}>
            <td><strong>{a.fullName}</strong>{self && <span className="badge" style={{ marginLeft: 6 }}>You</span>}<div className="muted" style={{ fontSize: 11 }}>{a.email}</div>{a.blockedBy && <div style={{ fontSize: 11, color: "var(--warning)" }}>No access: {a.blockedBy}</div>}</td>
            <td><select className="select-control" style={{ width: 200 }} aria-label={`Access for ${a.fullName}`} disabled={self} value={a.superAdmin ? "__super" : a.role?.id ?? ""}
              onChange={(e) => {
                const v = e.target.value;
                if (v === "__super" && !window.confirm(`Make ${a.fullName} a super admin? Super admins can do everything, including managing admins.`)) return;
                void change(a, v === "__super" ? { superAdmin: true } : { superAdmin: false, roleId: v }, `${a.fullName}: access changed.`);
              }}>
              <option value="__super">Super admin</option>{data.roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></td>
            <td><StatusBadge status={a.status} /></td><td>{a.mfaEnabled ? "On" : "Set up at first sign-in"}</td><td>{day(a.createdAt)}</td>
            <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>{!self && <>
              <button className="chip-button" onClick={() => void change(a, { status: a.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE" }, a.status === "ACTIVE" ? `${a.fullName} suspended and signed out.` : `${a.fullName} reactivated.`)}>{a.status === "ACTIVE" ? "Suspend" : "Reactivate"}</button>{" "}
              <button className="chip-button danger" aria-label={`Remove ${a.fullName}`} onClick={() => { if (window.confirm(`Remove ${a.fullName} from the admin team? Their account stays; admin access ends now.`)) void run(async () => { await api(`/platform/admins/${a.id}`, { method: "DELETE" }); await load(); }, `${a.fullName} removed.`); }}><Trash2 size={12} /></button>
            </>}</td>
          </tr>;
        })}
      </tbody></table></div>
    </section>
    <Roles data={data} run={run} reload={load} />
  </>;
}

function AddAdmin({ roles, domain, onAdd }: { roles: Role[]; domain: string | null; onAdd: (body: Record<string, unknown>) => void }) {
  const [email, setEmail] = useState("");
  const [access, setAccess] = useState(roles[0]?.id ?? "__super");
  return <form className="admin-inline" style={{ margin: "4px 0 16px" }} onSubmit={(e: FormEvent) => { e.preventDefault(); onAdd(access === "__super" ? { email, superAdmin: true } : { email, roleId: access }); }}>
    <input className="select-control" style={{ minWidth: 260 }} type="email" required placeholder={domain ? `name@${domain}` : "Email"} value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Admin email" />
    <select className="select-control" style={{ width: 200 }} value={access} onChange={(e) => setAccess(e.target.value)} aria-label="Access">{roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}<option value="__super">Super admin</option></select>
    <button className="button">Add</button>
    <span className="muted" style={{ fontSize: 12 }}>The person needs a verified Zyva Connect account with this email first.</span>
  </form>;
}

function Roles({ data, run, reload }: { data: Overview; run: (a: () => Promise<unknown>, done: string) => Promise<boolean>; reload: () => Promise<void> }) {
  const blank = { id: "", name: "", description: "", permissions: [] as string[] };
  const [form, setForm] = useState<typeof blank | null>(null);
  async function save(event: FormEvent) {
    event.preventDefault(); if (!form) return;
    const body = { name: form.name, description: form.description || null, permissions: form.permissions };
    const okay = await run(async () => { await api(form.id ? `/platform/roles/${form.id}` : "/platform/roles", { method: form.id ? "PATCH" : "POST", body: JSON.stringify(body) }); await reload(); }, form.id ? `${form.name} updated. Admins with this role get the change on their next request.` : `${form.name} created.`);
    if (okay) setForm(null);
  }
  const label = (key: string) => data.permissionCatalog.find((p) => p.key === key)?.label ?? key;
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Roles</div><div className="panel-description">What admins who aren't super admins can do. The server checks these on every request.</div></div>
      <button className="button secondary" onClick={() => setForm(blank)}><Plus size={14} /> New role</button></div>
    {form && <form onSubmit={save} className="panel" style={{ margin: "0 0 16px", background: "var(--blue-50)" }}>
      <div className="admin-form">
        <label className="field"><span>Name</span><input required minLength={2} maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Customer Support Admin" /></label>
        <label className="field"><span>Description</span><input maxLength={240} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
      </div>
      <fieldset className="perm-grid"><legend>Permissions</legend>{data.permissionCatalog.map((p) => <label key={p.key} className="perm-item">
        <input type="checkbox" checked={form.permissions.includes(p.key)} onChange={(e) => setForm({ ...form, permissions: e.target.checked ? [...form.permissions, p.key] : form.permissions.filter((k) => k !== p.key) })} />
        <span><strong>{p.label}</strong><small>{p.description}</small></span></label>)}</fieldset>
      <div className="mod-actions"><button className="button">Save role</button><button type="button" className="button secondary" onClick={() => setForm(null)}>Cancel</button></div>
    </form>}
    <div className="table-wrap"><table><thead><tr><th>Role</th><th>Permissions</th><th>Admins</th><th /></tr></thead><tbody>
      {data.roles.map((r) => <tr key={r.id}>
        <td><strong>{r.name}</strong>{r.description && <div className="muted" style={{ fontSize: 11 }}>{r.description}</div>}</td>
        <td><span className="onb-chips">{r.permissions.map((p) => <span key={p} className="badge">{label(p)}</span>)}</span></td><td>{r.adminCount}</td>
        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}><button className="chip-button" onClick={() => setForm({ id: r.id, name: r.name, description: r.description ?? "", permissions: r.permissions })}>Edit</button>{" "}
          <button className="chip-button danger" disabled={r.adminCount > 0} title={r.adminCount ? "Move its admins to another role first" : undefined} onClick={() => { if (window.confirm(`Delete the ${r.name} role?`)) void run(async () => { await api(`/platform/roles/${r.id}`, { method: "DELETE" }); await reload(); }, `${r.name} deleted.`); }}><Trash2 size={12} /></button></td>
      </tr>)}
      {!data.roles.length && <tr><td colSpan={4} className="muted">No roles yet. Create one to give admins limited access.</td></tr>}
    </tbody></table></div>
  </section>;
}
