"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Building2, Clock, MapPin, Pencil, Plus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SidePanel } from "@/components/knowledge-items";
import { monogram } from "@/components/logo";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Counts = { openLeads: number; customers: number; members: number; appointmentsThisWeek: number };
type Branch = { id: string; name: string; city: string | null; timezone: string | null; active: boolean; counts?: Counts };

const ZONES: string[] = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return ["Asia/Kolkata", "Asia/Dubai", "Asia/Singapore", "Europe/London", "America/New_York", "UTC"]; } })();
const validZone = (tz: string | null) => { if (!tz) return false; try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };
const num = (n: number) => n.toLocaleString("en-IN");

/** "3:42 pm" in the branch's time zone, and how far it is from the viewer's clock. */
function localTime(tz: string | null, now: Date) {
  if (!validZone(tz)) return null;
  const time = now.toLocaleTimeString("en-IN", { timeZone: tz!, hour: "numeric", minute: "2-digit" });
  const offset = (zone?: string) => { const d = new Date(now.toLocaleString("en-US", { timeZone: zone })); return d.getTime(); };
  const diffMin = Math.round((offset(tz!) - offset(undefined)) / 60_000);
  if (Math.abs(diffMin) < 1) return { time, diff: "your time" };
  const h = Math.floor(Math.abs(diffMin) / 60), m = Math.abs(diffMin) % 60;
  return { time, diff: `${diffMin > 0 ? "+" : "−"}${h ? `${h}h` : ""}${m ? ` ${m}m` : ""}`.replace("+ ", "+").replace("− ", "−") + " from you" };
}

export default function BranchesPage() {
  const orgId = useOrganisationId();
  const [rows, setRows] = useState<Branch[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Branch | "new" | null>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 30_000); return () => clearInterval(t); }, []);

  const load = useCallback(async () => {
    if (!orgId) return;
    setError("");
    try {
      const access = await api<{ permissions: string[] }>(`/organisations/${orgId}/access`).catch(() => ({ permissions: [] as string[] }));
      const manage = access.permissions.includes("settings.manage");
      setCanManage(manage);
      setRows(await api<Branch[]>(`/organisations/${orgId}/branches${manage ? "/overview" : ""}`));
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load branches"); setRows([]); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  const active = useMemo(() => (rows ?? []).filter((b) => b.active), [rows]);
  const inactive = useMemo(() => (rows ?? []).filter((b) => !b.active), [rows]);
  const totals = useMemo(() => active.reduce((t, b) => ({ openLeads: t.openLeads + (b.counts?.openLeads ?? 0), customers: t.customers + (b.counts?.customers ?? 0), members: t.members + (b.counts?.members ?? 0), appointmentsThisWeek: t.appointmentsThisWeek + (b.counts?.appointmentsThisWeek ?? 0) }), { openLeads: 0, customers: 0, members: 0, appointmentsThisWeek: 0 }), [active]);
  const hasCounts = Boolean(rows?.some((b) => b.counts));

  return <AppShell section="Branches">
    <div className="page-head">
      <div><h1>Branches</h1><p>Your locations, and the leads, customers and team members that belong to each.</p></div>
      {canManage && <button type="button" className="button" onClick={() => setEditing("new")}><Plus size={15} /> Add branch</button>}
    </div>
    {error && <div className="error-box" role="alert">{error}</div>}

    {hasCounts && active.length > 0 && <div className="metric-grid branch-totals">
      <Metric label="Active branches" value={num(active.length)} note={inactive.length ? `${inactive.length} inactive` : "All branches active"} />
      <Metric label="Open leads" value={num(totals.openLeads)} note="Assigned to a branch" />
      <Metric label="Customers" value={num(totals.customers)} note="Assigned to a branch" />
      <Metric label="Appointments" value={num(totals.appointmentsThisWeek)} note="Next 7 days" />
    </div>}

    {rows === null ? <div className="branch-grid">{[0, 1, 2].map((i) => <div key={i} className="branch-card skeleton" aria-hidden />)}</div>
      : active.length === 0 ? <div className="panel empty"><div className="empty-icon"><Building2 size={20} /></div><strong>No branches yet</strong><p>Add a branch for each location, so leads, customers and appointments can be organised by where they belong.</p>
        {canManage && <button type="button" className="button" onClick={() => setEditing("new")}><Plus size={15} /> Add branch</button>}</div>
      : <div className="branch-grid">{active.map((b) => <BranchCard key={b.id} b={b} now={now} share={totals.openLeads ? (b.counts?.openLeads ?? 0) / totals.openLeads : 0} canManage={canManage} onEdit={() => setEditing(b)} />)}</div>}

    {inactive.length > 0 && <>
      <div className="section-head"><h2>Inactive</h2><span className="muted">Hidden from branch pickers; their records stay</span></div>
      <div className="branch-grid">{inactive.map((b) => <BranchCard key={b.id} b={b} now={now} share={0} canManage={canManage} onEdit={() => setEditing(b)} />)}</div>
    </>}

    {editing && <BranchPanel organisationId={orgId} branch={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); await load(); }} />}
  </AppShell>;
}

function Metric({ label, value, note }: { label: string; value: string; note: string }) {
  return <div className="metric-card"><div className="metric-label">{label}</div><div className="metric-value">{value}</div><div className="metric-note">{note}</div></div>;
}

function BranchCard({ b, now, share, canManage, onEdit }: { b: Branch; now: Date; share: number; canManage: boolean; onEdit: () => void }) {
  const m = monogram(b.name);
  const clock = localTime(b.timezone, now);
  return <article className={`branch-card ${b.active ? "" : "inactive"}`}>
    <div className="branch-card-top">
      <span className="branch-mark" style={{ background: m.bg, color: m.fg }} aria-hidden>{m.letters}</span>
      <div className="branch-title">
        <h3>{b.name}</h3>
        <span><MapPin size={13} />{b.city || "City not set"}</span>
      </div>
      {!b.active && <span className="badge">Inactive</span>}
      {canManage && <button type="button" className="icon-button" aria-label={`Edit ${b.name}`} title="Edit" onClick={onEdit}><Pencil size={15} /></button>}
    </div>
    <div className="branch-clock">
      <Clock size={13} />
      {clock ? <><strong>{clock.time}</strong><span>{b.timezone} · {clock.diff}</span></> : <span>Time zone not set</span>}
    </div>
    {b.counts && <>
      <dl className="branch-stats">
        <div><dt>Open leads</dt><dd>{num(b.counts.openLeads)}</dd></div>
        <div><dt>Customers</dt><dd>{num(b.counts.customers)}</dd></div>
        <div><dt>Team</dt><dd>{num(b.counts.members)}</dd></div>
        <div><dt>Next 7 days</dt><dd>{num(b.counts.appointmentsThisWeek)}</dd></div>
      </dl>
      {b.active && <div className="branch-share" title={`${Math.round(share * 100)}% of open leads in a branch`}>
        <div className="branch-share-bar"><span style={{ width: `${Math.max(share * 100, share ? 2 : 0)}%` }} /></div>
        <span>{Math.round(share * 100)}% of open leads</span>
      </div>}
    </>}
  </article>;
}

function BranchPanel({ organisationId, branch, onClose, onSaved }: { organisationId: string; branch: Branch | null; onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(branch?.name ?? "");
  const [city, setCity] = useState(branch?.city ?? "");
  const [timezone, setTimezone] = useState(branch?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/organisations/${organisationId}/branches`;

  async function save(body: Record<string, unknown>) {
    setBusy(true); setError("");
    try {
      await api(branch ? `${base}/${branch.id}` : base, { method: branch ? "PATCH" : "POST", body: JSON.stringify(body) });
      await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save"); } finally { setBusy(false); }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (timezone && !validZone(timezone)) { setError("Choose a time zone from the list, such as Asia/Kolkata"); return; }
    void save(branch ? { name, city: city.trim() || null, timezone: timezone || null } : { name, city: city.trim() || undefined, timezone: timezone || undefined });
  }

  return <SidePanel title={branch ? `Edit ${branch.name}` : "Add a branch"} onClose={onClose}>
    <form className="side-panel-body" onSubmit={submit}>
      <div className="field"><label htmlFor="branch-name">Branch name</label><input id="branch-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Anna Nagar" /></div>
      <div className="field"><label htmlFor="branch-city">City</label><input id="branch-city" maxLength={100} value={city} onChange={(e) => setCity(e.target.value)} placeholder="Chennai" /></div>
      <div className="field"><label htmlFor="branch-tz">Time zone</label>
        <input id="branch-tz" list="branch-zones" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Kolkata" />
        <datalist id="branch-zones">{ZONES.map((z) => <option key={z} value={z} />)}</datalist>
        <p className="form-hint">Used for appointment times and the local clock on this page.</p></div>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="form-actions">
        <button type="submit" className="button" disabled={busy || !name.trim()}>{busy ? "Saving…" : branch ? "Save changes" : "Add branch"}</button>
        <button type="button" className="button secondary" onClick={onClose}>Cancel</button>
      </div>
      {branch && <div className="branch-danger">
        <div><strong>{branch.active ? "Deactivate branch" : "Reactivate branch"}</strong>
          <span>{branch.active ? "It's hidden from branch pickers. Leads, customers and team members keep it, and you can reactivate it at any time." : "It shows in branch pickers again."}</span></div>
        <button type="button" className={branch.active ? "chip-button danger" : "button secondary"} disabled={busy}
          onClick={() => { if (!branch.active || confirm(`Deactivate ${branch.name}?`)) void save({ active: !branch.active }); }}>{branch.active ? "Deactivate" : "Reactivate"}</button>
      </div>}
    </form>
  </SidePanel>;
}
