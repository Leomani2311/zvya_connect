"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { Plus, Search } from "lucide-react";
import { PlatformShell, StatusBadge, can, day, usePlatformAdmin, useNotice } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Row = { id: string; name: string; status: string; industry: string | null; createdAt: string; plan: { id: string; name: string } | null; members: number; customers: number; owner: { fullName: string; email: string; status: string } | null };
type Page = { data: Row[]; nextCursor: string | null };
type Plan = { id: string; name: string; active: boolean };

const FILTERS = [["", "All"], ["ACTIVE", "Active"], ["SUSPENDED", "Suspended"], ["DELETED", "Deleted"]] as const;

export default function OrganisationsPage() {
  return <PlatformShell title="Organisations" eyebrow="Customers" permission="tenants.view"><Organisations /></PlatformShell>;
}

function Organisations() {
  const admin = usePlatformAdmin();
  const [rows, setRows] = useState<Row[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const { run, banner } = useNotice();

  const load = useCallback(async (after?: string) => {
    setLoading(true);
    const params = new URLSearchParams({ ...(status ? { status } : {}), ...(term ? { q: term } : {}), ...(after ? { cursor: after } : {}) });
    try {
      const page = await api<Page>(`/platform/tenants?${params}`);
      setRows((current) => after ? [...current, ...page.data] : page.data); setCursor(page.nextCursor);
    } finally { setLoading(false); }
  }, [status, term]);
  useEffect(() => { void load(); }, [load]);

  return <>
    {banner}
    <div className="admin-toolbar">
      <form className="admin-search" role="search" onSubmit={(e: FormEvent) => { e.preventDefault(); setTerm(q.trim()); }}>
        <Search size={15} /><input aria-label="Search organisations" placeholder="Search by name" value={q} onChange={(e) => setQ(e.target.value)} />
      </form>
      <div className="admin-filters" role="group" aria-label="Status">{FILTERS.map(([value, label]) => <button key={value} className="button secondary" aria-pressed={status === value} onClick={() => setStatus(value)}>{label}</button>)}</div>
      {can(admin, "tenants.manage") && !admin?.scope.organisationIds && <button className="button" onClick={() => setCreating(!creating)}><Plus size={15} /> New organisation</button>}
    </div>
    {creating && <CreateOrganisation onDone={(message) => { setCreating(false); void run(async () => { await load(); }, message); }} />}
    <section className="panel">
      <div className="table-wrap"><table><thead><tr><th>Organisation</th><th>Owner</th><th>Status</th><th>Plan</th><th>Members</th><th>Customers</th><th>Created</th></tr></thead><tbody>
        {rows.map((o) => <tr key={o.id}>
          <td><Link className="text-link" href={`/platform/organisations/view?id=${o.id}`}><strong>{o.name}</strong></Link>{o.industry && <div className="muted" style={{ fontSize: 11 }}>{o.industry}</div>}</td>
          <td>{o.owner ? <>{o.owner.fullName}<div className="muted" style={{ fontSize: 11 }}>{o.owner.email}{o.owner.status === "INVITED" ? " · invited" : ""}</div></> : "—"}</td>
          <td><StatusBadge status={o.status} /></td><td>{o.plan?.name ?? "No plan"}</td><td>{o.members}</td><td>{o.customers.toLocaleString()}</td><td>{day(o.createdAt)}</td>
        </tr>)}
      </tbody></table></div>
      {!loading && !rows.length && <p className="panel-description">No organisations match.</p>}
      {cursor && <button className="button secondary" disabled={loading} style={{ marginTop: 12 }} onClick={() => void load(cursor)}>{loading ? "Loading…" : "Load more"}</button>}
    </section>
  </>;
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
