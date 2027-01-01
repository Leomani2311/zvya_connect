"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { Download, Plus, Search } from "lucide-react";
import { PlatformShell, StatusBadge, can, day, usePlatformAdmin, useNotice } from "@/components/platform-shell";
import { api, apiDownload } from "@/lib/api";

type Row = { id: string; name: string; status: string; industry: string | null; createdAt: string; plan: { id: string; name: string } | null; supportOwner: { id: string; fullName: string } | null; members: number; customers: number; owner: { fullName: string; email: string; status: string } | null };
type Page = { data: Row[]; nextCursor: string | null };
type Plan = { id: string; name: string; active: boolean };
type FilterOptions = { plans: Plan[]; industries: string[]; supportOwners: Array<{ id: string; fullName: string }> };
type BulkResult = { done: number; skipped: number; failed: number; results: Array<{ id: string; outcome: string; message?: string }> };

const STATUSES = [["", "All"], ["ACTIVE", "Active"], ["SUSPENDED", "Suspended"], ["DELETED", "Deleted"]] as const;
const SORTS = [["newest", "Newest first"], ["oldest", "Oldest first"], ["name", "Name A–Z"], ["members", "Most members"]] as const;
const EMPTY = { status: "", plan: "", industry: "", support: "", createdFrom: "", createdTo: "", sort: "newest" };

export default function OrganisationsPage() {
  return <PlatformShell title="Organisations" eyebrow="Customers" permission="tenants.view"><Organisations /></PlatformShell>;
}

function Organisations() {
  const admin = usePlatformAdmin();
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [filters, setFilters] = useState(EMPTY);
  const [options, setOptions] = useState<FilterOptions | null>(null);
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkResult, setBulkResult] = useState<{ result: BulkResult; names: Map<string, string> } | null>(null);
  const { run, banner } = useNotice();
  const manage = can(admin, "tenants.manage");

  const params = useCallback((after?: string) => {
    const entries = Object.entries({ ...filters, q: term }).filter(([key, value]) => value && !(key === "sort" && value === "newest"));
    return new URLSearchParams([...entries, ...(after ? [["cursor", after]] : [])]);
  }, [filters, term]);
  const load = useCallback(async (after?: string) => {
    setLoading(true);
    try {
      const page = await api<Page>(`/platform/tenants?${params(after)}`);
      setRows((current) => after ? [...current, ...page.data] : page.data); setCursor(page.nextCursor);
      if (!after) setSelected(new Set());
    } finally { setLoading(false); }
  }, [params]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { api<FilterOptions>("/platform/tenants/filters").then(setOptions).catch(() => setOptions(null)); }, []);

  const set = (key: keyof typeof EMPTY, value: string) => setFilters((f) => ({ ...f, [key]: value }));
  const filtered = Object.entries(filters).some(([key, value]) => value !== EMPTY[key as keyof typeof EMPTY]) || term;
  const toggle = (id: string) => setSelected((s) => { const next = new Set(s); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));

  return <>
    {banner}
    <div className="admin-toolbar">
      <form className="admin-search" role="search" onSubmit={(e: FormEvent) => { e.preventDefault(); setTerm(q.trim()); }}>
        <Search size={15} /><input aria-label="Search organisations" placeholder="Search by name" value={q} onChange={(e) => setQ(e.target.value)} />
      </form>
      <div className="admin-filters" role="group" aria-label="Status">{STATUSES.map(([value, label]) => <button key={value} className="button secondary" aria-pressed={filters.status === value} onClick={() => set("status", value)}>{label}</button>)}</div>
      <div className="admin-inline">
        {can(admin, "exports.run") && can(admin, "tenants.view") && <button className="button secondary" onClick={() => void run(() => apiDownload(`/platform/tenants/export?${params()}`, "organisations.csv"), "Export downloaded. It is recorded in the platform audit.")}><Download size={15} /> Export CSV</button>}
        {manage && !admin?.scope.organisationIds && <button className="button" onClick={() => setCreating(!creating)}><Plus size={15} /> New organisation</button>}
      </div>
    </div>
    <div className="admin-inline org-filters" aria-label="More filters">
      <select className="select-control" aria-label="Plan" value={filters.plan} onChange={(e) => set("plan", e.target.value)}>
        <option value="">Any plan</option><option value="none">No plan</option>{options?.plans.map((p) => <option key={p.id} value={p.id}>{p.name}{p.active ? "" : " (retired)"}</option>)}</select>
      <select className="select-control" aria-label="Industry" value={filters.industry} onChange={(e) => set("industry", e.target.value)}>
        <option value="">Any industry</option>{options?.industries.map((i) => <option key={i} value={i}>{i}</option>)}</select>
      <select className="select-control" aria-label="Support owner" value={filters.support} onChange={(e) => set("support", e.target.value)}>
        <option value="">Any support owner</option><option value="me">Mine</option><option value="none">Unassigned</option>{options?.supportOwners.map((o) => <option key={o.id} value={o.id}>{o.fullName}</option>)}</select>
      <label className="org-date"><span>From</span><input type="date" className="select-control" value={filters.createdFrom} max={filters.createdTo || undefined} onChange={(e) => set("createdFrom", e.target.value)} /></label>
      <label className="org-date"><span>To</span><input type="date" className="select-control" value={filters.createdTo} min={filters.createdFrom || undefined} onChange={(e) => set("createdTo", e.target.value)} /></label>
      <select className="select-control" aria-label="Sort" value={filters.sort} onChange={(e) => set("sort", e.target.value)}>{SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
      {filtered && <button className="chip-button" onClick={() => { setFilters(EMPTY); setQ(""); setTerm(""); }}>Clear filters</button>}
    </div>
    {creating && <CreateOrganisation onDone={(message) => { setCreating(false); void run(async () => { await load(); }, message); }} />}
    {manage && selected.size > 0 && <BulkBar ids={[...selected]} owners={options?.supportOwners ?? []} onDone={async (result) => { setBulkResult({ result, names: new Map(rows.map((r) => [r.id, r.name])) }); await load(); }} onCancel={() => setSelected(new Set())} />}
    {bulkResult && <section className="panel" role="status" style={{ marginBottom: 16 }}>
      <div className="panel-heading"><div className="panel-title">Bulk action: {bulkResult.result.done} done · {bulkResult.result.skipped} skipped · {bulkResult.result.failed} failed</div>
        <button className="chip-button" onClick={() => setBulkResult(null)}>Dismiss</button></div>
      {bulkResult.result.results.filter((r) => r.outcome !== "done").map((r) => <div key={r.id} className="muted" style={{ fontSize: 12 }}>{bulkResult.names.get(r.id) ?? r.id}: {r.outcome}{r.message ? ` (${r.message})` : ""}</div>)}
    </section>}
    <section className="panel">
      <div className="table-wrap"><table><thead><tr>
        {manage && <th style={{ width: 32 }}><input type="checkbox" aria-label="Select all shown" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))} /></th>}
        <th>Organisation</th><th>Owner</th><th>Status</th><th>Plan</th><th>Support</th><th>Members</th><th>Customers</th><th>Created</th></tr></thead><tbody>
        {rows.map((o) => <tr key={o.id} aria-selected={selected.has(o.id)}>
          {manage && <td><input type="checkbox" aria-label={`Select ${o.name}`} checked={selected.has(o.id)} onChange={() => toggle(o.id)} /></td>}
          <td><Link className="text-link" href={`/platform/organisations/view?id=${o.id}`}><strong>{o.name}</strong></Link>{o.industry && <div className="muted" style={{ fontSize: 11 }}>{o.industry}</div>}</td>
          <td>{o.owner ? <>{o.owner.fullName}<div className="muted" style={{ fontSize: 11 }}>{o.owner.email}{o.owner.status === "INVITED" ? " · invited" : ""}</div></> : "—"}</td>
          <td><StatusBadge status={o.status} /></td><td>{o.plan?.name ?? "No plan"}</td><td>{o.supportOwner?.fullName ?? <span className="muted">Unassigned</span>}</td><td>{o.members}</td><td>{o.customers.toLocaleString()}</td><td>{day(o.createdAt)}</td>
        </tr>)}
      </tbody></table></div>
      {!loading && !rows.length && <p className="panel-description">No organisations match.</p>}
      {cursor && <button className="button secondary" disabled={loading} style={{ marginTop: 12 }} onClick={() => void load(cursor)}>{loading ? "Loading…" : "Load more"}</button>}
    </section>
  </>;
}

/** Suspend, reactivate or assign a support owner for the selected organisations (at most 50). */
function BulkBar({ ids, owners, onDone, onCancel }: { ids: string[]; owners: FilterOptions["supportOwners"]; onDone: (result: BulkResult) => Promise<void>; onCancel: () => void }) {
  const [action, setAction] = useState<"suspend" | "reactivate" | "assign_support">("suspend");
  const [reason, setReason] = useState("");
  const [owner, setOwner] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const tooMany = ids.length > 50;
  const needsReason = action !== "assign_support";

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const body = action === "assign_support" ? { action, organisationIds: ids, supportOwnerUserId: owner || null, ...(reason.trim() ? { reason: reason.trim() } : {}) } : { action, organisationIds: ids, reason: reason.trim() };
      const outcome = await api<BulkResult>("/platform/tenants/bulk", { method: "POST", body: JSON.stringify(body) });
      await onDone(outcome);
    } catch (e) { setError(e instanceof Error ? e.message : "The bulk action failed"); }
    finally { setBusy(false); }
  }

  return <section className="panel bulk-bar" aria-label="Bulk actions" style={{ marginBottom: 16 }}>
    <form className="admin-inline" onSubmit={submit}>
      <strong>{ids.length} selected</strong>
      <select className="select-control" aria-label="Action" value={action} onChange={(e) => setAction(e.target.value as typeof action)}>
        <option value="suspend">Suspend</option><option value="reactivate">Reactivate</option><option value="assign_support">Assign support owner</option></select>
      {action === "assign_support" && <select className="select-control" aria-label="Support owner" value={owner} onChange={(e) => setOwner(e.target.value)}>
        <option value="">Nobody (unassign)</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.fullName}</option>)}</select>}
      <input className="select-control" style={{ minWidth: 260, flex: 1 }} required={needsReason} minLength={needsReason ? 5 : undefined} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)}
        placeholder={needsReason ? "Reason (kept in each organisation's status history)" : "Note (optional)"} aria-label="Reason" />
      <button className={`button ${action === "suspend" ? "danger-text" : ""}`} disabled={busy || tooMany || (needsReason && reason.trim().length < 5)}>{busy ? "Working…" : "Apply"}</button>
      <button type="button" className="button secondary" onClick={onCancel}>Clear selection</button>
    </form>
    {tooMany && <p className="error-box" role="alert" style={{ marginTop: 10 }}>Select at most 50 organisations at a time.</p>}
    {error && <p className="error-box" role="alert" style={{ marginTop: 10 }}>{error}</p>}
  </section>;
}

function CreateOrganisation({ onDone }: { onDone: (message: string) => void }) {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [form, setForm] = useState({ name: "", ownerName: "", ownerEmail: "", planId: "", timezone: "Asia/Kolkata" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [inviteUrl, setInviteUrl] = useState("");
  useEffect(() => { api<{ plans: Plan[] }>("/platform/settings").then((s) => setPlans(s.plans.filter((p) => p.active))).catch(() => setPlans([])); }, []);

  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const result = await api<{ id: string; inviteSent?: boolean; inviteUrl?: string }>("/platform/tenants", { method: "POST", body: JSON.stringify({ ...form, planId: form.planId || null }) });
      if (result.inviteUrl) setInviteUrl(result.inviteUrl);
      else onDone(`${form.name} created. The owner has been emailed an invitation.`);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not create the organisation"); }
    finally { setBusy(false); }
  }

  if (inviteUrl) return <section className="panel" style={{ marginBottom: 16 }}>
    <div className="panel-title">Organisation created</div>
    <p className="panel-description">Email isn't set up here, so send the owner this invitation link yourself. It expires in 7 days.</p>
    <div className="copy-field"><input readOnly value={inviteUrl} onFocus={(e) => e.target.select()} aria-label="Invitation link" /></div>
    <button className="button secondary" style={{ marginTop: 12 }} onClick={() => onDone(`${form.name} created.`)}>Done</button>
  </section>;

  return <section className="panel" style={{ marginBottom: 16 }}>
    <div className="panel-title">New organisation</div>
    <p className="panel-description">Creates the organisation with a main branch and default pipeline, and invites its owner. Self-service sign-ups use onboarding templates instead.</p>
    <form onSubmit={submit}>
      <div className="admin-form">
        <label className="field"><span>Organisation name</span><input required minLength={2} maxLength={180} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        <label className="field"><span>Owner's name</span><input required maxLength={180} value={form.ownerName} onChange={(e) => setForm({ ...form, ownerName: e.target.value })} /></label>
        <label className="field"><span>Owner's email</span><input required type="email" value={form.ownerEmail} onChange={(e) => setForm({ ...form, ownerEmail: e.target.value })} /></label>
        <label className="field"><span>Plan</span><select value={form.planId} onChange={(e) => setForm({ ...form, planId: e.target.value })}><option value="">No plan</option>{plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label className="field"><span>Time zone</span><input required value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} /></label>
      </div>
      {error && <div className="error-box" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
      <button className="button" disabled={busy}>{busy ? "Creating…" : "Create and invite owner"}</button>
    </form>
  </section>;
}
