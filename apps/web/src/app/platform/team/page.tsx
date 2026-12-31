"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Mail, Plus, Trash2, X } from "lucide-react";
import { PlatformShell, StatusBadge, day, usePlatformAdmin, useNotice, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Org = { id: string; name: string };
type AdminRow = {
  id: string; userId: string; email: string; fullName: string; superAdmin: boolean; status: "ACTIVE" | "SUSPENDED"; role: { id: string; name: string } | null;
  createdAt: string; mfaEnabled: boolean; blockedBy: string | null; organisations: Org[]; accessExpiresAt: string | null; lastActiveAt: string | null; manageable: boolean;
};
type Invitation = { id: string; email: string; superAdmin: boolean; role: { id: string; name: string } | null; organisations: Org[]; accessExpiresAt: string | null; createdAt: string; expiresAt: string; expired: boolean; invitedBy: { fullName: string } | null };
type Role = { id: string; name: string; description: string | null; permissions: string[]; adminCount: number };
type Overview = {
  domain: string | null;
  canGrant: { superAdmin: boolean; editRoles: boolean; permissions: string[] };
  admins: AdminRow[]; invitations: Invitation[]; roles: Role[];
  permissionCatalog: Array<{ key: string; label: string; description: string; scopable: boolean }>;
};
type Access = { superAdmin: boolean; roleId: string; organisations: Org[]; until: string };
type Run = (action: () => Promise<unknown>, done: string) => Promise<boolean>;

const SUPER = "__super";
/** yyyy-mm-dd for a date input, in local time. */
const dateInput = (value: string | Date) => { const d = new Date(value); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const accessBody = (a: Access) => a.superAdmin
  ? { superAdmin: true, organisationIds: [], accessExpiresAt: null }
  : { superAdmin: false, roleId: a.roleId, organisationIds: a.organisations.map((o) => o.id), accessExpiresAt: a.until ? new Date(`${a.until}T23:59:59`).toISOString() : null };

export default function TeamPage() {
  return <PlatformShell title="Admin team" eyebrow="Platform administration" permission="admins.manage"><Team /></PlatformShell>;
}

function Team() {
  const [data, setData] = useState<Overview | null>(null);
  const [inviting, setInviting] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [inviteUrl, setInviteUrl] = useState("");
  const { run, banner } = useNotice();
  const load = useCallback(async () => setData(await api<Overview>("/platform/admins")), []);
  useEffect(() => { void load().catch(() => undefined); }, [load]);

  async function invite(body: Record<string, unknown>, label: string) {
    let url = "";
    const okay = await run(async () => {
      const result = await api<{ inviteSent: boolean; inviteUrl?: string }>("/platform/admin-invitations", { method: "POST", body: JSON.stringify(body) });
      url = result.inviteUrl ?? "";
      await load();
    }, `Invitation sent to ${label}. The link works once, for 7 days.`);
    setInviteUrl(url);
    return okay;
  }
  const change = (a: AdminRow, body: Record<string, unknown>, done: string) => run(async () => { await api(`/platform/admins/${a.id}`, { method: "PATCH", body: JSON.stringify(body) }); await load(); }, done);

  if (!data) return <div className="panel" role="status">Loading the admin team…</div>;
  const grantable = data.roles.filter((r) => data.canGrant.superAdmin || r.permissions.every((p) => data.canGrant.permissions.includes(p)));

  return <>
    {banner}
    {inviteUrl && <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title">Invitation link</div>
      <p className="panel-description">Email isn't set up here, so send this link yourself. It works once, for 7 days.</p>
      <div className="copy-field"><input readOnly value={inviteUrl} onFocus={(e) => e.target.select()} aria-label="Invitation link" /></div>
    </section>}

    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-heading">
        <div><div className="panel-title">Admins</div><div className="panel-description">Only {data.domain ? <strong>@{data.domain}</strong> : "admin domain"} accounts can use the console, always with two-step verification. Nobody can change their own access, and you can give at most the permissions you hold.</div></div>
        <button className="button" onClick={() => { setInviting(!inviting); setEditing(null); }}><Plus size={15} /> Invite admin</button>
      </div>
      {inviting && <div className="admin-editor">
        <AccessForm withEmail domain={data.domain} roles={grantable} canSuper={data.canGrant.superAdmin} initial={{ superAdmin: false, roleId: grantable[0]?.id ?? "", organisations: [], until: "" }} submitLabel="Send invitation"
          onCancel={() => setInviting(false)} onSubmit={async (access, email) => { if (await invite({ email, ...accessBody(access) }, email!)) setInviting(false); }} />
      </div>}
      <div className="table-wrap"><table><thead><tr><th>Admin</th><th>Access</th><th>Status</th><th>Two-step</th><th>Last active</th><th /></tr></thead><tbody>
        {data.admins.map((a) => <AdminRowView key={a.id} a={a} editing={editing === a.id} roles={grantable} canSuper={data.canGrant.superAdmin}
          onEdit={() => { setEditing(editing === a.id ? null : a.id); setInviting(false); }}
          onSave={async (access) => { if (access.superAdmin && !a.superAdmin && !window.confirm(`Make ${a.fullName} a super admin? Super admins can do everything, including managing other admins.`)) return; if (await change(a, accessBody(access), `${a.fullName}: access changed.`)) setEditing(null); }}
          onStatus={() => void change(a, { status: a.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE" }, a.status === "ACTIVE" ? `${a.fullName} suspended and signed out.` : `${a.fullName} reactivated.`)}
          onRemove={() => { if (window.confirm(`Remove ${a.fullName} from the admin team? Their account stays; admin access ends now.`)) void run(async () => { await api(`/platform/admins/${a.id}`, { method: "DELETE" }); await load(); }, `${a.fullName} removed.`); }} />)}
      </tbody></table></div>
    </section>

    {data.invitations.length > 0 && <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title">Pending invitations</div>
      <div className="table-wrap"><table><thead><tr><th>Email</th><th>Access</th><th>Invited</th><th>Link</th><th /></tr></thead><tbody>
        {data.invitations.map((i) => <tr key={i.id}>
          <td>{i.email}</td>
          <td><AccessSummary superAdmin={i.superAdmin} role={i.role} organisations={i.organisations} until={i.accessExpiresAt} /></td>
          <td>{i.invitedBy?.fullName ?? "—"}<div className="muted" style={{ fontSize: 11 }}>{when(i.createdAt)}</div></td>
          <td>{i.expired ? <StatusBadge status="expired" /> : <>Until {day(i.expiresAt)}</>}</td>
          <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
            {(i.superAdmin ? data.canGrant.superAdmin : !i.role || grantable.some((r) => r.id === i.role!.id)) && <>
              {i.role || i.superAdmin ? <button className="chip-button" title="Send a new link; the old one stops working" onClick={() => void invite({ email: i.email, superAdmin: i.superAdmin, roleId: i.role?.id ?? null, organisationIds: i.organisations.map((o) => o.id), accessExpiresAt: i.accessExpiresAt && new Date(i.accessExpiresAt) > new Date() ? i.accessExpiresAt : null }, i.email)}><Mail size={12} /> Send again</button> : null}{" "}
              <button className="chip-button danger" onClick={() => void run(async () => { await api(`/platform/admin-invitations/${i.id}`, { method: "DELETE" }); await load(); }, `Invitation to ${i.email} withdrawn.`)}>Withdraw</button>
            </>}
          </td>
        </tr>)}
      </tbody></table></div>
    </section>}

    <Roles data={data} run={run} reload={load} />
  </>;
}

function AccessSummary({ superAdmin, role, organisations, until }: { superAdmin: boolean; role: { name: string } | null; organisations: Org[]; until: string | null }) {
  return <>
    <strong style={{ fontWeight: 600 }}>{superAdmin ? "Super admin" : role?.name ?? "No role"}</strong>
    {organisations.length > 0 && <div className="scope-chips" title="Limited to these organisations">{organisations.map((o) => <span key={o.id} className="badge">{o.name}</span>)}</div>}
    {until && <div className="muted" style={{ fontSize: 11 }}>Until {day(until)}</div>}
  </>;
}

function AdminRowView({ a, editing, roles, canSuper, onEdit, onSave, onStatus, onRemove }: { a: AdminRow; editing: boolean; roles: Role[]; canSuper: boolean; onEdit: () => void; onSave: (access: Access) => void; onStatus: () => void; onRemove: () => void }) {
  const me = usePlatformAdmin();
  const self = a.userId === me?.user.id;
  return <>
    <tr>
      <td><strong>{a.fullName}</strong>{self && <span className="badge" style={{ marginLeft: 6 }}>You</span>}<div className="muted" style={{ fontSize: 11 }}>{a.email}</div>
        {a.blockedBy && <div style={{ fontSize: 11, color: "var(--warning)" }}>No access: {a.blockedBy}</div>}</td>
      <td><AccessSummary superAdmin={a.superAdmin} role={a.role} organisations={a.organisations} until={a.accessExpiresAt} /></td>
      <td><StatusBadge status={a.status} /></td><td>{a.mfaEnabled ? "On" : "At first sign-in"}</td><td>{a.lastActiveAt ? when(a.lastActiveAt) : "—"}</td>
      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>{a.manageable && <>
        <button className="chip-button" aria-expanded={editing} onClick={onEdit}>{editing ? "Close" : "Change access"}</button>{" "}
        <button className="chip-button" onClick={onStatus}>{a.status === "ACTIVE" ? "Suspend" : "Reactivate"}</button>{" "}
        <button className="chip-button danger" aria-label={`Remove ${a.fullName}`} onClick={onRemove}><Trash2 size={12} /></button>
      </>}</td>
    </tr>
    {editing && <tr><td colSpan={6}><div className="admin-editor" style={{ margin: 0 }}>
      <AccessForm roles={roles.some((r) => r.id === a.role?.id) || !a.role ? roles : [...roles, { ...a.role, description: null, permissions: [], adminCount: 0 }]} canSuper={canSuper}
        initial={{ superAdmin: a.superAdmin, roleId: a.role?.id ?? roles[0]?.id ?? "", organisations: a.organisations, until: a.accessExpiresAt ? dateInput(a.accessExpiresAt) : "" }}
        submitLabel="Save access" onCancel={onEdit} onSubmit={(access) => onSave(access)} />
    </div></td></tr>}
  </>;
}

/** Access given to an admin: super admin, or a role limited (optionally) to organisations and an end date. */
function AccessForm({ withEmail, domain, roles, canSuper, initial, submitLabel, onSubmit, onCancel }: {
  withEmail?: boolean; domain?: string | null; roles: Role[]; canSuper: boolean; initial: Access; submitLabel: string;
  onSubmit: (access: Access, email?: string) => void; onCancel: () => void;
}) {
  const [email, setEmail] = useState("");
  const [access, setAccess] = useState<Access>(initial);
  const tomorrow = dateInput(new Date(Date.now() + 86_400_000));
  return <form onSubmit={(e: FormEvent) => { e.preventDefault(); onSubmit(access, email.trim()); }}>
    <div className="admin-form">
      {withEmail && <label className="field"><span>Email</span><input type="email" required autoFocus placeholder={domain ? `name@${domain}` : "Email"} value={email} onChange={(e) => setEmail(e.target.value)} /></label>}
      <label className="field"><span>Access</span><select value={access.superAdmin ? SUPER : access.roleId} onChange={(e) => setAccess(e.target.value === SUPER ? { superAdmin: true, roleId: "", organisations: [], until: "" } : { ...access, superAdmin: false, roleId: e.target.value })}>
        {roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        {canSuper && <option value={SUPER}>Super admin (everything)</option>}
        {!roles.length && !canSuper && <option value="">No role you can give</option>}
      </select></label>
      <label className="field"><span>Access ends</span><input type="date" min={tomorrow} disabled={access.superAdmin} value={access.until} onChange={(e) => setAccess({ ...access, until: e.target.value })} aria-describedby="until-help" />
        <small id="until-help" className="muted" style={{ fontSize: 11 }}>{access.superAdmin ? "Super admins have no end date" : "Leave empty for no end date"}</small></label>
    </div>
    {!access.superAdmin && <OrganisationPicker value={access.organisations} onChange={(organisations) => setAccess({ ...access, organisations })} />}
    <div className="mod-actions" style={{ marginTop: 12 }}><button className="button" disabled={!access.superAdmin && !access.roleId}>{submitLabel}</button><button type="button" className="button secondary" onClick={onCancel}>Cancel</button></div>
  </form>;
}

function OrganisationPicker({ value, onChange }: { value: Org[]; onChange: (orgs: Org[]) => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Org[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      api<{ data: Org[] }>(`/platform/tenants?status=ACTIVE${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`).then((page) => setResults(page.data.map(({ id, name }) => ({ id, name })))).catch(() => setResults([]));
    }, 200);
    return () => clearTimeout(timer);
  }, [q, open]);
  const choices = results.filter((r) => !value.some((v) => v.id === r.id));
  return <div className="field" style={{ marginBottom: 0 }}>
    <span>Limit to organisations</span>
    <div className="org-picker">
      <input placeholder="Search organisations to add" value={q} onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }} aria-label="Search organisations to add" />
      {open && choices.length > 0 && <div className="org-picker-results" role="listbox">{choices.map((o) => <button type="button" role="option" aria-selected={false} key={o.id} onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange([...value, o]); setQ(""); setOpen(false); }}>{o.name}</button>)}</div>}
    </div>
    <div className="scope-chips">{value.length ? value.map((o) => <span key={o.id} className="badge blue">{o.name}<button type="button" className="chip-remove" aria-label={`Remove ${o.name}`} onClick={() => onChange(value.filter((v) => v.id !== o.id))}><X size={11} /></button></span>)
      : <small className="muted" style={{ fontSize: 11 }}>None: every organisation. A limited admin keeps only organisation and user permissions from their role.</small>}</div>
  </div>;
}

function Roles({ data, run, reload }: { data: Overview; run: Run; reload: () => Promise<void> }) {
  const blank = { id: "", name: "", description: "", permissions: [] as string[] };
  const [form, setForm] = useState<typeof blank | null>(null);
  const editable = data.canGrant.editRoles;
  async function save(event: FormEvent) {
    event.preventDefault(); if (!form) return;
    const body = { name: form.name, description: form.description || null, permissions: form.permissions };
    const okay = await run(async () => { await api(form.id ? `/platform/roles/${form.id}` : "/platform/roles", { method: form.id ? "PATCH" : "POST", body: JSON.stringify(body) }); await reload(); }, form.id ? `${form.name} updated. Admins with this role get the change on their next request.` : `${form.name} created.`);
    if (okay) setForm(null);
  }
  const label = (key: string) => data.permissionCatalog.find((p) => p.key === key)?.label ?? key;
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Roles</div><div className="panel-description">What admins who aren't super admins can do. The server checks these on every request.{editable ? "" : " Only super admins can change roles."}</div></div>
      {editable && <button className="button secondary" onClick={() => setForm(blank)}><Plus size={14} /> New role</button>}</div>
    {form && <form onSubmit={save} className="admin-editor">
      <div className="admin-form">
        <label className="field"><span>Name</span><input required minLength={2} maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Customer Support Admin" /></label>
        <label className="field"><span>Description</span><input maxLength={240} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
      </div>
      <fieldset className="perm-grid"><legend>Permissions</legend>{data.permissionCatalog.map((p) => <label key={p.key} className="perm-item">
        <input type="checkbox" checked={form.permissions.includes(p.key)} onChange={(e) => setForm({ ...form, permissions: e.target.checked ? [...form.permissions, p.key] : form.permissions.filter((k) => k !== p.key) })} />
        <span><strong>{p.label}</strong><small>{p.description}{p.scopable ? "" : " · whole platform: dropped for limited admins"}</small></span></label>)}</fieldset>
      <div className="mod-actions"><button className="button">Save role</button><button type="button" className="button secondary" onClick={() => setForm(null)}>Cancel</button></div>
    </form>}
    <div className="table-wrap"><table><thead><tr><th>Role</th><th>Permissions</th><th>Admins</th>{editable && <th />}</tr></thead><tbody>
      {data.roles.map((r) => <tr key={r.id}>
        <td><strong>{r.name}</strong>{r.description && <div className="muted" style={{ fontSize: 11 }}>{r.description}</div>}</td>
        <td><span className="onb-chips">{r.permissions.map((p) => <span key={p} className="badge">{label(p)}</span>)}</span></td><td>{r.adminCount}</td>
        {editable && <td style={{ textAlign: "right", whiteSpace: "nowrap" }}><button className="chip-button" onClick={() => setForm({ id: r.id, name: r.name, description: r.description ?? "", permissions: r.permissions })}>Edit</button>{" "}
          <button className="chip-button danger" disabled={r.adminCount > 0} title={r.adminCount ? "Move its admins to another role first" : undefined} onClick={() => { if (window.confirm(`Delete the ${r.name} role? Pending invitations with it are withdrawn.`)) void run(async () => { await api(`/platform/roles/${r.id}`, { method: "DELETE" }); await reload(); }, `${r.name} deleted.`); }}><Trash2 size={12} /></button></td>}
      </tr>)}
      {!data.roles.length && <tr><td colSpan={4} className="muted">No roles yet.{editable ? " Create one to give admins limited access." : ""}</td></tr>}
    </tbody></table></div>
  </section>;
}
