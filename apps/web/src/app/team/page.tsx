"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Clock, Copy, Layers, Mail, Pencil, Plus, Search, ShieldCheck, Trash2, UserPlus, UsersRound, X } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Ref = { id: string; name: string };
type Member = {
  id: string; userId: string; fullName: string; email: string; status: "INVITED" | "ACTIVE" | "SUSPENDED";
  role: string; roleName: string; customRole: Ref | null; category: (Ref & { color: string }) | null; branch: Ref | null;
  shiftIds: string[]; inviteExpired: boolean; joinedAt: string; isYou: boolean;
};
type Role = { id: string; name: string; description: string | null; permissions: string[]; memberCount: number };
type Category = { id: string; name: string; description: string | null; color: string; memberCount: number; openLeadCount: number };
type Shift = { id: string; name: string; startTime: string; endTime: string; days: number[]; active: boolean; branch: Ref | null; memberCount: number };
type Overview = {
  members: Member[]; roles: Role[]; categories: Category[]; shifts: Shift[]; branches: Ref[];
  builtInRoles: Array<{ key: string; label: string; permissions: string[] }>;
  permissionCatalog: Array<{ key: string; group: string; label: string; description: string }>;
  categoryColors: string[];
};
type Access = { role: string; roleName: string; permissions: string[] };
type Tab = "members" | "roles" | "categories" | "shifts";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const STATUS_BADGE: Record<Member["status"], string> = { ACTIVE: "green", INVITED: "amber", SUSPENDED: "" };
/** Role <select> values: a built-in role key, or "custom:<id>". */
const roleValue = (m: { role: string; customRole?: Ref | null }) => m.role === "CUSTOM" && m.customRole ? `custom:${m.customRole.id}` : m.role;
const roleBody = (value: string) => value.startsWith("custom:") ? { role: "CUSTOM", customRoleId: value.slice(7) } : { role: value, customRoleId: null };
const daysLabel = (days: number[]) => days.length === 7 ? "Every day" : days.join(",") === "1,2,3,4,5" ? "Mon–Fri" : days.join(",") === "1,2,3,4,5,6" ? "Mon–Sat" : days.map((d) => DAYS[d]).join(", ");

export default function TeamPage() {
  const orgId = useOrganisationId();
  const [data, setData] = useState<Overview | null>(null);
  const [access, setAccess] = useState<Access | null>(null);
  const [tab, setTab] = useState<Tab>("members");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ text: string; link?: string } | null>(null);

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      const [overview, me] = await Promise.all([api<Overview>(`/organisations/${orgId}/team`), api<Access>(`/organisations/${orgId}/access`)]);
      setData(overview); setAccess(me); setError("");
    } catch (e) { setError((e as Error).message); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  /** Runs a change, shows its error or success, then reloads. */
  const run = useCallback(async (action: () => Promise<unknown>, success?: string) => {
    setError(""); setNotice(null);
    try { await action(); if (success) setNotice({ text: success }); await load(); return true; }
    catch (e) { setError((e as Error).message); return false; }
  }, [load]);

  const canManage = Boolean(access?.permissions.includes("team.manage"));
  const isOwner = access?.role === "OWNER";
  const base = `/organisations/${orgId}`;
  const counts = useMemo(() => ({
    active: data?.members.filter((m) => m.status === "ACTIVE").length ?? 0,
    invited: data?.members.filter((m) => m.status === "INVITED").length ?? 0,
  }), [data]);

  return <AppShell section="Team">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Team</h1><p className="subhead">Invite your staff, decide what each role can do, group people into categories and plan their shifts.</p></div></div>
    <section className="manage-stat-grid team-stats" aria-label="Team summary">
      <div className="manage-stat"><span>Active members</span><strong>{data ? counts.active : "—"}</strong></div>
      <div className="manage-stat"><span>Pending invitations</span><strong>{data ? counts.invited : "—"}</strong></div>
      <div className="manage-stat"><span>Categories · Shifts</span><strong>{data ? `${data.categories.length} · ${data.shifts.length}` : "—"}</strong></div>
    </section>
    <div className="tab-bar" role="tablist" aria-label="Team sections">
      {([["members", "Members", UsersRound], ["roles", "Roles & permissions", ShieldCheck], ["categories", "Categories", Layers], ["shifts", "Shifts", Clock]] as const).map(([key, label, Icon]) =>
        <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "tab active" : "tab"} onClick={() => setTab(key)}><Icon size={15} />{label}</button>)}
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice.text}{notice.link && <CopyLink url={notice.link} />}</div>}
    {!data ? <section className="panel"><span className="skeleton" style={{ height: 18, width: "40%" }} /><span className="skeleton" style={{ height: 120, marginTop: 14 }} /></section>
      : tab === "members" ? <MembersTab data={data} base={base} canManage={canManage} isOwner={isOwner} run={run} onInvited={(text, link) => setNotice({ text, link })} />
      : tab === "roles" ? <RolesTab data={data} base={base} isOwner={isOwner} run={run} />
      : tab === "categories" ? <CategoriesTab data={data} base={base} canManage={canManage} run={run} />
      : <ShiftsTab data={data} base={base} canManage={canManage} run={run} />}
  </AppShell>;
}

type TabProps = { data: Overview; base: string; run: (action: () => Promise<unknown>, success?: string) => Promise<boolean> };

// ---------------- Members ----------------

function MembersTab({ data, base, canManage, isOwner, run, onInvited }: TabProps & { canManage: boolean; isOwner: boolean; onInvited: (text: string, link?: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Member | null>(null);
  const [confirmRemove, setConfirmRemove] = useState("");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [status, setStatus] = useState("");
  const shiftName = useMemo(() => new Map(data.shifts.map((s) => [s.id, s.name])), [data.shifts]);
  const visible = data.members.filter((m) =>
    (!query || `${m.fullName} ${m.email}`.toLowerCase().includes(query.toLowerCase()))
    && (!category || (category === "none" ? !m.category : m.category?.id === category))
    && (!status || m.status === status));

  async function resend(m: Member) {
    try {
      const result = await api<{ inviteSent: boolean; inviteUrl?: string }>(`${base}/team/members/${m.id}/resend-invite`, { method: "POST" });
      onInvited(result.inviteSent ? `A new invitation was emailed to ${m.email}.` : `Email isn't set up here, so share this new link with ${m.fullName}:`, result.inviteUrl);
    } catch (e) { onInvited(`Could not resend: ${(e as Error).message}`); }
  }

  return <>
    {canManage && (adding
      ? <InviteForm data={data} base={base} isOwner={isOwner} onClose={() => setAdding(false)} onDone={(text, link) => { setAdding(false); onInvited(text, link); }} />
      : null)}
    {editing && <MemberEditor key={editing.id} member={editing} data={data} base={base} isOwner={isOwner} onClose={() => setEditing(null)} run={run} />}
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Members</div><div className="panel-description">{data.members.length} people with access or a pending invitation</div></div>
        {canManage && !adding && <button className="button" onClick={() => { setAdding(true); setEditing(null); }}><UserPlus size={15} /> Add member</button>}</div>
      <div className="filter-row">
        <label className="searchbar" style={{ margin: 0 }}><Search size={15} /><input placeholder="Search name or email" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search members" /></label>
        <select className="select-control" value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Filter by category"><option value="">All categories</option>{data.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}<option value="none">No category</option></select>
        <select className="select-control" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status"><option value="">All statuses</option><option value="ACTIVE">Active</option><option value="INVITED">Invited</option><option value="SUSPENDED">Suspended</option></select>
      </div>
      <div className="table-wrap"><table>
        <thead><tr><th>Member</th><th>Role</th><th>Category</th><th>Branch</th><th>Shifts</th><th>Status</th>{canManage && <th aria-label="Actions" />}</tr></thead>
        <tbody>{visible.map((m) => <tr key={m.id}>
          <td><div className="person-cell"><span className="person-dot">{m.fullName.split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase()}</span><span><span className="person-name">{m.fullName}{m.isYou && <span className="badge blue" style={{ marginLeft: 6 }}>You</span>}</span><span className="person-meta" style={{ display: "block" }}>{m.email}</span></span></div></td>
          <td>{m.roleName}{m.role === "CUSTOM" && <span className="person-meta" style={{ display: "block" }}>Custom role</span>}</td>
          <td>{m.category ? <span className={`category-chip ${m.category.color}`}>{m.category.name}</span> : <span className="muted">—</span>}</td>
          <td>{m.branch?.name ?? <span className="muted">All</span>}</td>
          <td>{m.shiftIds.length ? m.shiftIds.map((id) => shiftName.get(id)).filter(Boolean).join(", ") : <span className="muted">—</span>}</td>
          <td><span className={`badge ${STATUS_BADGE[m.status]}`}>{m.status === "INVITED" && m.inviteExpired ? "invite expired" : m.status.toLowerCase()}</span></td>
          {canManage && <td><div className="row-actions">
            {!m.isYou && <button className="chip-button" onClick={() => { setEditing(m); setAdding(false); }}><Pencil size={12} /> Edit</button>}
            {m.status === "INVITED" && <button className="chip-button" onClick={() => resend(m)}><Mail size={12} /> Resend</button>}
            {!m.isYou && m.status !== "INVITED" && <button className="chip-button" onClick={() => run(() => api(`${base}/team/members/${m.id}`, { method: "PATCH", body: JSON.stringify({ status: m.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE" }) }), m.status === "ACTIVE" ? `${m.fullName} is suspended and can no longer open this workspace.` : `${m.fullName} is active again.`)}>{m.status === "ACTIVE" ? "Suspend" : "Activate"}</button>}
            {!m.isYou && (confirmRemove === m.id
              ? <><button className="chip-button danger" onClick={() => run(() => api(`${base}/team/members/${m.id}`, { method: "DELETE" }), `${m.fullName} was removed from the team.`).then(() => setConfirmRemove(""))}>Confirm remove</button><button className="chip-button" onClick={() => setConfirmRemove("")}>Cancel</button></>
              : <button className="chip-button" aria-label={`Remove ${m.fullName}`} onClick={() => setConfirmRemove(m.id)}><Trash2 size={12} /></button>)}
          </div></td>}
        </tr>)}</tbody>
      </table></div>
      {!visible.length && <div className="empty"><div className="empty-icon"><UsersRound size={18} /></div><strong>No members match</strong><p>Try clearing the search or filters.</p></div>}
    </section>
  </>;
}

/** Role, category, branch and shift pickers shared by the invite and edit forms. */
function AccessFields({ data, isOwner, value, onChange }: { data: Overview; isOwner: boolean; value: AccessValue; onChange: (v: AccessValue) => void }) {
  const set = (patch: Partial<AccessValue>) => onChange({ ...value, ...patch });
  const permissions = value.role.startsWith("custom:") ? data.roles.find((r) => r.id === value.role.slice(7))?.permissions ?? [] : data.builtInRoles.find((r) => r.key === value.role)?.permissions ?? [];
  return <>
    <label className="field"><span>Role</span><select value={value.role} onChange={(e) => set({ role: e.target.value })}>
      <optgroup label="Built-in roles">{data.builtInRoles.filter((r) => isOwner || r.key !== "OWNER").map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}</optgroup>
      {data.roles.length > 0 && <optgroup label="Custom roles">{data.roles.map((r) => <option key={r.id} value={`custom:${r.id}`}>{r.name}</option>)}</optgroup>}
    </select></label>
    <label className="field"><span>Category</span><select value={value.teamCategoryId} onChange={(e) => set({ teamCategoryId: e.target.value })}><option value="">No category</option>{data.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
    <label className="field"><span>Branch</span><select value={value.branchId} onChange={(e) => set({ branchId: e.target.value })}><option value="">All branches</option>{data.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
    <div className="field"><span>Shifts</span>{data.shifts.length ? <div className="check-grid">{data.shifts.map((s) => <label key={s.id}><input type="checkbox" checked={value.shiftIds.includes(s.id)} onChange={(e) => set({ shiftIds: e.target.checked ? [...value.shiftIds, s.id] : value.shiftIds.filter((id) => id !== s.id) })} />{s.name} <span className="muted">{s.startTime}–{s.endTime}</span></label>)}</div> : <span className="muted">No shifts yet. Create them in the Shifts tab.</span>}</div>
    <p className="form-hint">This role can: {permissions.length ? permissions.map((p) => data.permissionCatalog.find((c) => c.key === p)?.label ?? p).join(" · ") : "view records only"}.</p>
  </>;
}
type AccessValue = { role: string; teamCategoryId: string; branchId: string; shiftIds: string[] };
const accessBody = (v: AccessValue) => ({ ...roleBody(v.role), teamCategoryId: v.teamCategoryId || null, branchId: v.branchId || null, shiftIds: v.shiftIds });

function InviteForm({ data, base, isOwner, onClose, onDone }: { data: Overview; base: string; isOwner: boolean; onClose: () => void; onDone: (text: string, link?: string) => void }) {
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [value, setValue] = useState<AccessValue>({ role: "SUPPORT_EXECUTIVE", teamCategoryId: "", branchId: "", shiftIds: [] });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const result = await api<{ inviteSent: boolean; inviteUrl?: string }>(`${base}/team/members`, { method: "POST", body: JSON.stringify({ fullName, email, ...accessBody(value) }) });
      onDone(result.inviteSent ? `Invitation emailed to ${email}. They join once they accept it.` : `Email isn't set up here, so share this invitation link with ${fullName}:`, result.inviteUrl);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <section className="panel editor-panel">
    <div className="panel-heading"><div><div className="panel-title">Add a team member</div><div className="panel-description">They get an email invitation to set their password and join. Access starts when they accept.</div></div><button className="icon-button" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
    <form onSubmit={submit} className="form-grid">
      <label className="field"><span>Full name</span><input required maxLength={180} value={fullName} onChange={(e) => setFullName(e.target.value)} /></label>
      <label className="field"><span>Email</span><input required type="email" maxLength={320} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
      <AccessFields data={data} isOwner={isOwner} value={value} onChange={setValue} />
      {error && <div className="form-message" role="alert" style={{ gridColumn: "1/-1" }}>{error}</div>}
      <div className="form-actions"><button className="button" disabled={busy}><Mail size={15} />{busy ? "Sending…" : "Send invitation"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </section>;
}

function MemberEditor({ member, data, base, isOwner, onClose, run }: Omit<TabProps, "data"> & { data: Overview; member: Member; isOwner: boolean; onClose: () => void }) {
  const [value, setValue] = useState<AccessValue>({ role: roleValue(member), teamCategoryId: member.category?.id ?? "", branchId: member.branch?.id ?? "", shiftIds: member.shiftIds });
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (await run(() => api(`${base}/team/members/${member.id}`, { method: "PATCH", body: JSON.stringify(accessBody(value)) }), `${member.fullName}'s access was updated.`)) onClose();
  }
  return <section className="panel editor-panel">
    <div className="panel-heading"><div><div className="panel-title">Edit {member.fullName}</div><div className="panel-description">{member.email}</div></div><button className="icon-button" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
    <form onSubmit={submit} className="form-grid">
      <AccessFields data={data} isOwner={isOwner} value={value} onChange={setValue} />
      <div className="form-actions"><button className="button">Save changes</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </section>;
}

function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="copy-field" style={{ marginTop: 8 }}><input readOnly value={url} onFocus={(e) => e.target.select()} aria-label="Invitation link" /><button type="button" className="button secondary" onClick={() => navigator.clipboard.writeText(url).then(() => setCopied(true))}><Copy size={14} />{copied ? "Copied" : "Copy"}</button></div>;
}

// ---------------- Roles ----------------

function RolesTab({ data, base, isOwner, run }: TabProps & { isOwner: boolean }) {
  const [editing, setEditing] = useState<Role | "new" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState("");
  const groups = useMemo(() => [...new Set(data.permissionCatalog.map((p) => p.group))], [data.permissionCatalog]);
  const label = (key: string) => data.permissionCatalog.find((p) => p.key === key)?.label ?? key;
  return <>
    {editing && <RoleEditor key={editing === "new" ? "new" : editing.id} role={editing === "new" ? null : editing} data={data} groups={groups} base={base} run={run} onClose={() => setEditing(null)} />}
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Custom roles</div><div className="panel-description">{isOwner ? "Create roles that fit how your clinic works, and choose exactly what each can do." : "Only owners can create or change roles."}</div></div>
        {isOwner && !editing && <button className="button" onClick={() => setEditing("new")}><Plus size={15} /> New role</button>}</div>
      {data.roles.length ? <div className="card-list">{data.roles.map((r) => <div key={r.id} className="list-card">
        <div className="list-card-head"><div><strong>{r.name}</strong><span className="muted">{r.memberCount} member{r.memberCount === 1 ? "" : "s"}{r.description ? ` · ${r.description}` : ""}</span></div>
          {isOwner && <div className="row-actions"><button className="chip-button" onClick={() => setEditing(r)}><Pencil size={12} /> Edit</button>
            {confirmDelete === r.id ? <><button className="chip-button danger" onClick={() => run(() => api(`${base}/team/roles/${r.id}`, { method: "DELETE" }), `Role "${r.name}" deleted.`).then(() => setConfirmDelete(""))}>Confirm delete</button><button className="chip-button" onClick={() => setConfirmDelete("")}>Cancel</button></>
              : <button className="chip-button" aria-label={`Delete ${r.name}`} onClick={() => setConfirmDelete(r.id)}><Trash2 size={12} /></button>}</div>}</div>
        <div className="perm-chips">{r.permissions.length ? r.permissions.map((p) => <span key={p} className="badge blue">{label(p)}</span>) : <span className="badge">View only</span>}</div>
      </div>)}</div> : <div className="empty"><div className="empty-icon"><ShieldCheck size={18} /></div><strong>No custom roles yet</strong><p>The built-in roles below cover common jobs. Add your own when you need a different mix, such as &quot;Front desk&quot; or &quot;Tele-caller&quot;.</p></div>}
    </section>
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Built-in roles</div><div className="panel-description">These are fixed. Every member can view records; these are the extra things each role can do.</div></div></div>
      <div className="card-list">{data.builtInRoles.map((r) => <div key={r.key} className="list-card">
        <div className="list-card-head"><div><strong>{r.label}</strong><span className="muted">{data.members.filter((m) => m.role === r.key).length} members</span></div></div>
        <div className="perm-chips">{r.permissions.length === data.permissionCatalog.length ? <span className="badge green">Everything{r.key === "OWNER" ? ", including roles" : ""}</span> : r.permissions.map((p) => <span key={p} className="badge blue">{label(p)}</span>)}</div>
      </div>)}</div>
    </section>
  </>;
}

function RoleEditor({ role, data, groups, base, run, onClose }: TabProps & { role: Role | null; groups: string[]; onClose: () => void }) {
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [permissions, setPermissions] = useState<string[]>(role?.permissions ?? ["records.write"]);
  const toggle = (key: string, on: boolean) => setPermissions((list) => on ? [...list, key] : list.filter((p) => p !== key));
  async function submit(event: FormEvent) {
    event.preventDefault();
    const body = JSON.stringify({ name, description: description || null, permissions });
    const ok = await run(() => role ? api(`${base}/team/roles/${role.id}`, { method: "PATCH", body }) : api(`${base}/team/roles`, { method: "POST", body }),
      role ? `Role "${name}" saved. Members with it get the new access straight away.` : `Role "${name}" created. Give it to members from the Members tab.`);
    if (ok) onClose();
  }
  return <section className="panel editor-panel">
    <div className="panel-heading"><div><div className="panel-title">{role ? `Edit ${role.name}` : "New role"}</div><div className="panel-description">Members with this role can always view records. Tick what else they can do.</div></div><button className="icon-button" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
    <form onSubmit={submit}>
      <div className="form-grid">
        <label className="field"><span>Role name</span><input required maxLength={80} placeholder="e.g. Front desk" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field"><span>Description <span className="muted">(optional)</span></span><input maxLength={240} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      </div>
      <div className="perm-groups">{groups.map((group) => <fieldset key={group} className="perm-group"><legend>{group}</legend>
        {data.permissionCatalog.filter((p) => p.group === group).map((p) => <label key={p.key} className="perm-option"><input type="checkbox" checked={permissions.includes(p.key)} onChange={(e) => toggle(p.key, e.target.checked)} /><span><strong>{p.label}</strong><small>{p.description}</small></span></label>)}
      </fieldset>)}</div>
      <div className="form-actions" style={{ marginTop: 14 }}><button className="button">{role ? "Save role" : "Create role"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button><span className="muted">{permissions.length} of {data.permissionCatalog.length} permissions</span></div>
    </form>
  </section>;
}

// ---------------- Categories ----------------

function CategoriesTab({ data, base, canManage, run }: TabProps & { canManage: boolean }) {
  const [editing, setEditing] = useState<Category | "new" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState("");
  return <>
    {editing && <CategoryEditor key={editing === "new" ? "new" : editing.id} category={editing === "new" ? null : editing} data={data} base={base} run={run} onClose={() => setEditing(null)} />}
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Team categories</div><div className="panel-description">Group staff by department or job, such as Doctors, Front desk or Tele-callers. Each member can be in one category. Leads can be given to a team, and automation can share a team's leads between its members.</div></div>
        {canManage && !editing && <button className="button" onClick={() => setEditing("new")}><Plus size={15} /> New category</button>}</div>
      {data.categories.length ? <div className="card-grid">{data.categories.map((c) => <div key={c.id} className="list-card">
        <div className="list-card-head"><div><span className={`category-chip ${c.color}`}>{c.name}</span><span className="muted" style={{ marginTop: 8 }}>{c.memberCount} member{c.memberCount === 1 ? "" : "s"} · <a className="text-link" href={`/leads?team=${c.id}`}>{c.openLeadCount} open lead{c.openLeadCount === 1 ? "" : "s"}</a></span></div>
          {canManage && <div className="row-actions"><button className="chip-button" aria-label={`Edit ${c.name}`} onClick={() => setEditing(c)}><Pencil size={12} /></button>
            {confirmDelete === c.id ? <button className="chip-button danger" onClick={() => run(() => api(`${base}/team/categories/${c.id}`, { method: "DELETE" }), `Category "${c.name}" deleted. Its members stay in the team.`).then(() => setConfirmDelete(""))}>Confirm</button>
              : <button className="chip-button" aria-label={`Delete ${c.name}`} onClick={() => setConfirmDelete(c.id)}><Trash2 size={12} /></button>}</div>}</div>
        {c.description && <p className="muted" style={{ margin: "8px 0 0" }}>{c.description}</p>}
        <div className="member-names">{data.members.filter((m) => m.category?.id === c.id).map((m) => m.fullName).join(", ") || "No one yet"}</div>
      </div>)}</div> : <div className="empty"><div className="empty-icon"><Layers size={18} /></div><strong>No categories yet</strong><p>Create a category, then put members in it from the Members tab.</p></div>}
    </section>
  </>;
}

function CategoryEditor({ category, data, base, run, onClose }: TabProps & { category: Category | null; onClose: () => void }) {
  const [name, setName] = useState(category?.name ?? "");
  const [description, setDescription] = useState(category?.description ?? "");
  const [color, setColor] = useState(category?.color ?? "blue");
  async function submit(event: FormEvent) {
    event.preventDefault();
    const body = JSON.stringify({ name, description: description || null, color });
    if (await run(() => category ? api(`${base}/team/categories/${category.id}`, { method: "PATCH", body }) : api(`${base}/team/categories`, { method: "POST", body }), `Category "${name}" saved.`)) onClose();
  }
  return <section className="panel editor-panel">
    <div className="panel-heading"><div className="panel-title">{category ? `Edit ${category.name}` : "New category"}</div><button className="icon-button" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
    <form onSubmit={submit} className="form-grid">
      <label className="field"><span>Name</span><input required maxLength={80} placeholder="e.g. Front desk" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="field"><span>Description <span className="muted">(optional)</span></span><input maxLength={240} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <div className="field"><span>Colour</span><div className="swatches" role="radiogroup" aria-label="Colour">{data.categoryColors.map((c) => <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className={`swatch ${c}${color === c ? " selected" : ""}`} onClick={() => setColor(c)} />)}</div></div>
      <div className="form-actions"><button className="button">Save category</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </section>;
}

// ---------------- Shifts ----------------

function ShiftsTab({ data, base, canManage, run }: TabProps & { canManage: boolean }) {
  const [editing, setEditing] = useState<Shift | "new" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState("");
  return <>
    {editing && <ShiftEditor key={editing === "new" ? "new" : editing.id} shift={editing === "new" ? null : editing} data={data} base={base} run={run} onClose={() => setEditing(null)} />}
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Shifts</div><div className="panel-description">Set your working hours, then assign members to them from the Members tab.</div></div>
        {canManage && !editing && <button className="button" onClick={() => setEditing("new")}><Plus size={15} /> New shift</button>}</div>
      {data.shifts.length ? <div className="card-grid">{data.shifts.map((s) => <div key={s.id} className={`list-card${s.active ? "" : " inactive"}`}>
        <div className="list-card-head"><div><strong>{s.name}</strong><span className="shift-time"><Clock size={13} />{s.startTime} – {s.endTime}{s.endTime < s.startTime ? " (next day)" : ""}</span></div>
          {canManage && <div className="row-actions"><button className="chip-button" aria-label={`Edit ${s.name}`} onClick={() => setEditing(s)}><Pencil size={12} /></button>
            {confirmDelete === s.id ? <button className="chip-button danger" onClick={() => run(() => api(`${base}/team/shifts/${s.id}`, { method: "DELETE" }), `Shift "${s.name}" deleted.`).then(() => setConfirmDelete(""))}>Confirm</button>
              : <button className="chip-button" aria-label={`Delete ${s.name}`} onClick={() => setConfirmDelete(s.id)}><Trash2 size={12} /></button>}</div>}</div>
        <div className="day-strip">{DAYS.map((d, i) => <span key={d} className={s.days.includes(i) ? "on" : ""}>{d[0]}</span>)}</div>
        <div className="muted" style={{ marginTop: 8 }}>{daysLabel(s.days)} · {s.branch?.name ?? "All branches"}{s.active ? "" : " · paused"}</div>
        <div className="member-names">{data.members.filter((m) => m.shiftIds.includes(s.id)).map((m) => m.fullName).join(", ") || "No one assigned"}</div>
      </div>)}</div> : <div className="empty"><div className="empty-icon"><Clock size={18} /></div><strong>No shifts yet</strong><p>Add shifts such as &quot;Morning 9–1&quot; and &quot;Evening 4–8&quot;.</p></div>}
    </section>
  </>;
}

function ShiftEditor({ shift, data, base, run, onClose }: TabProps & { shift: Shift | null; onClose: () => void }) {
  const [name, setName] = useState(shift?.name ?? "");
  const [startTime, setStartTime] = useState(shift?.startTime ?? "09:00");
  const [endTime, setEndTime] = useState(shift?.endTime ?? "17:00");
  const [days, setDays] = useState<number[]>(shift?.days ?? [1, 2, 3, 4, 5, 6]);
  const [branchId, setBranchId] = useState(shift?.branch?.id ?? "");
  const [active, setActive] = useState(shift?.active ?? true);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!days.length) { setError("Pick at least one day"); return; }
    const body = JSON.stringify({ name, startTime, endTime, days, branchId: branchId || null, active });
    if (await run(() => shift ? api(`${base}/team/shifts/${shift.id}`, { method: "PATCH", body }) : api(`${base}/team/shifts`, { method: "POST", body }), `Shift "${name}" saved.`)) onClose();
  }
  return <section className="panel editor-panel">
    <div className="panel-heading"><div className="panel-title">{shift ? `Edit ${shift.name}` : "New shift"}</div><button className="icon-button" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
    <form onSubmit={submit} className="form-grid">
      <label className="field"><span>Name</span><input required maxLength={80} placeholder="e.g. Morning" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="field"><span>Branch</span><select value={branchId} onChange={(e) => setBranchId(e.target.value)}><option value="">All branches</option>{data.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
      <label className="field"><span>Starts</span><input type="time" required value={startTime} onChange={(e) => setStartTime(e.target.value)} /></label>
      <label className="field"><span>Ends</span><input type="time" required value={endTime} onChange={(e) => setEndTime(e.target.value)} /></label>
      <div className="field" style={{ gridColumn: "1/-1" }}><span>Days</span><div className="day-picker">{DAYS.map((d, i) => <button key={d} type="button" aria-pressed={days.includes(i)} className={days.includes(i) ? "on" : ""} onClick={() => setDays((list) => list.includes(i) ? list.filter((x) => x !== i) : [...list, i])}>{d}</button>)}</div></div>
      {shift && <label className="check-grid" style={{ gridColumn: "1/-1" }}><span><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Shift is in use</span></label>}
      {error && <div className="form-message" role="alert" style={{ gridColumn: "1/-1" }}>{error}</div>}
      <div className="form-actions"><button className="button">Save shift</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </section>;
}
