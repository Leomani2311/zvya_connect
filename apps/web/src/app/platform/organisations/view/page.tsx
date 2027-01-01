"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { ArrowLeft, LogIn, Pin, PinOff, Trash2 } from "lucide-react";
import { Metric, PlatformShell, StatusBadge, actionLabel, can, day, rupees, usePlatformAdmin, useNotice, when } from "@/components/platform-shell";
import { OrgSubscription } from "@/components/org-subscription";
import { api } from "@/lib/api";

type Tenant = {
  id: string; name: string; status: "ACTIVE" | "SUSPENDED" | "DELETED"; timezone: string; industry: string | null; gstin: string | null; createdAt: string; branches: number;
  plan: { id: string; name: string; priceMonthlyPaise: number; maxUsers: number | null; maxCustomers: number | null } | null;
  features: { effective: Record<string, boolean>; overrides: Record<string, boolean>; defaults: Record<string, boolean> };
  usage: { users: number; customers: number; openLeads: number; messagesThisMonth: number };
  members: Array<{ id: string; role: string; status: string; createdAt: string; userId: string; fullName: string; email: string; accountStatus: string }>;
  accessGrants: Array<{ id: string; admin: { fullName: string; email: string }; reason: string; createdAt: string; expiresAt: string; endedAt: string | null; live: boolean }>;
  recentActivity: Array<{ id: string; action: string; objectType: string; createdAt: string; actor: { fullName: string; email: string } | null }>;
  supportOwner: { id: string; fullName: string; email: string } | null;
  subscription: { plan: { id: string; name: string; active: boolean } | null; listPriceMonthlyPaise: number; limits: Record<"users" | "customers", { used: number; max: number | null }>; billing: "not_set_up" };
  modules: Array<{ key: string; name: string; category: string; status: string }>;
  statusHistory: Array<{ id: string; from: string; to: string; reason: string; createdAt: string; actor: { fullName: string } | null }>;
  entitlements: {
    subscription: { state: "none" } | { state: "in_force" | "lapsed"; status: string; plan: { code: string; name: string } | null; modules: string[] };
    features: Record<string, { on: boolean; source: "platform_default" | "organisation_override" | "subscription" | "module"; modules?: string[] }>;
    limits: Record<string, { max: number | null; enforced: boolean; source: "subscription" | "lapsed" | "plan" | "no_plan" | "not_enforced"; planMax?: number | null; addons?: number; extra?: number }>;
    usage: Record<string, number>;
  };
  limitOverrides: Array<{ id: string; limitKey: string; extra: number; reason: string; expiresAt: string | null; createdAt: string; createdBy: { fullName: string } | null; revokedAt: string | null; revokeReason: string | null; revokedBy: { fullName: string } | null; state: "active" | "expired" | "revoked" }>;
};
type RegistryEntry = { key: string; type: "feature" | "capacity" | "allowance"; label: string; unit?: string; period?: string; enforced: boolean };
type Person = { id: string; fullName: string };
type TimelineItem = { id: string; kind: "event" | "note"; action: string; at: string; actor: Person | null; body?: string; pinned?: boolean; metadata?: Record<string, unknown> | null };
type Timeline = { data: TimelineItem[]; nextBefore: string | null };
type Settings = { features: Array<{ key: string; label: string; description: string }>; plans: Array<{ id: string; name: string; active: boolean; priceMonthlyPaise: number }> };

export default function OrganisationPage() {
  return <PlatformShell title="Organisation" eyebrow="Customers" permission="tenants.view"
    actions={<Link className="button secondary" href="/platform/organisations"><ArrowLeft size={14} /> All organisations</Link>}><Organisation /></PlatformShell>;
}

function Organisation() {
  const admin = usePlatformAdmin();
  const [id, setId] = useState("");
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [loadError, setLoadError] = useState("");
  const { run, banner } = useNotice();
  const manage = can(admin, "tenants.manage");

  useEffect(() => setId(new URLSearchParams(window.location.search).get("id") ?? ""), []);
  const load = useCallback(async () => {
    if (!id) return;
    try { const [t, s] = await Promise.all([api<Tenant>(`/platform/tenants/${encodeURIComponent(id)}`), api<Settings>("/platform/settings")]); setTenant(t); setSettings(s); }
    catch (e) { setLoadError(e instanceof Error ? e.message : "Could not load this organisation"); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const update = (body: Record<string, unknown>, done: string) => run(async () => { setTenant(await api<Tenant>(`/platform/tenants/${id}`, { method: "PATCH", body: JSON.stringify(body) })); }, done);

  if (loadError) return <div className="error-box" role="alert">{loadError}</div>;
  if (!tenant || !settings) return <div className="panel" role="status">Loading organisation…</div>;

  return <>
    {banner}
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-heading">
        <div><div className="panel-title" style={{ fontSize: 18 }}>{tenant.name} <StatusBadge status={tenant.status} /></div>
          <div className="panel-description">{tenant.industry ?? "No industry"} · {tenant.timezone} · {tenant.branches} branch{tenant.branches === 1 ? "" : "es"} · created {day(tenant.createdAt)}{tenant.gstin ? ` · GSTIN ${tenant.gstin}` : ""}</div></div>
        {manage && tenant.status !== "DELETED" && <StatusChange tenant={tenant} onChange={(status, reason) => update({ status, reason }, status === "SUSPENDED" ? `${tenant.name} suspended. Its data is kept; members can't sign in to it.` : `${tenant.name} reactivated.`)} />}
      </div>
    </section>

    <section className="metric-grid" aria-label="Usage">
      <Metric label="Team members" value={String(tenant.usage.users)} note={tenant.plan?.maxUsers ? `of ${tenant.plan.maxUsers} on the plan` : "No plan limit"} />
      <Metric label="Customers" value={tenant.usage.customers.toLocaleString()} note={tenant.plan?.maxCustomers ? `of ${tenant.plan.maxCustomers.toLocaleString()} on the plan` : "No plan limit"} />
      <Metric label="Open leads" value={tenant.usage.openLeads.toLocaleString()} note="Across all pipelines" />
      <Metric label="Messages this month" value={tenant.usage.messagesThisMonth.toLocaleString()} note="Email, SMS and WhatsApp" />
    </section>

    <section className="content-grid">
      <div className="panel">
        <div className="panel-title">Details and plan</div>
        {manage ? <DetailsForm tenant={tenant} plans={settings.plans} onSave={(body) => update(body, "Organisation updated.")} />
          : <p className="panel-description">Plan: {tenant.plan ? `${tenant.plan.name} (${rupees(tenant.plan.priceMonthlyPaise)}/month)` : "No plan"}</p>}
      </div>
      <div className="panel">
        <div className="panel-title">Features</div>
        <p className="panel-description">"Default" follows the platform setting. A subscription, and business-template modules, can also switch features off.</p>
        <div className="mod-list">{settings.features.map((f) => {
          const override = tenant.features.overrides[f.key];
          return <div key={f.key} className="mod-row">
            <span className="onb-option-text"><strong>{f.label} <span className={`badge ${tenant.features.effective[f.key] ? "green" : ""}`}>{tenant.features.effective[f.key] ? "on" : "off"}</span></strong><small>{f.description}</small>
              <small className="source-note">{featureSource(tenant, f.key)}</small></span>
            {manage ? <select className="select-control" style={{ width: 130 }} aria-label={`${f.label} for this organisation`} value={override === undefined ? "" : override ? "on" : "off"}
              onChange={(e) => void update({ features: { [f.key]: e.target.value === "" ? null : e.target.value === "on" } }, `${f.label}: ${e.target.value || "default"}.`)}>
              <option value="">Default ({tenant.features.defaults[f.key] ? "on" : "off"})</option><option value="on">On</option><option value="off">Off</option></select> : null}
          </div>;
        })}</div>
      </div>
    </section>

    <section className="content-grid">
      <div className="org-stack">
        <Limits tenant={tenant} manage={manage} run={run} reload={load} />
        <OrgSubscription tenantId={tenant.id} manage={manage} recordPayments={can(admin, "payments.record")} refundPayments={can(admin, "payments.refund")} deleted={tenant.status === "DELETED"} run={run} />
        <SupportOwner tenant={tenant} manage={manage} onSave={(supportOwnerUserId) => update({ supportOwnerUserId }, supportOwnerUserId ? "Support owner assigned." : "Support owner removed.")} />
        <div className="panel">
          <div className="panel-title">Status history</div>
          {tenant.statusHistory.length ? <div className="activity-list">{tenant.statusHistory.map((c) => <div className="activity-item" key={c.id}><div>
            <div className="activity-text"><StatusBadge status={c.from} /> → <StatusBadge status={c.to} /> {c.reason}</div>
            <div className="activity-time">{c.actor?.fullName ?? "Unknown admin"} · {when(c.createdAt)}</div></div></div>)}</div>
            : <p className="panel-description">The status has never changed.</p>}
        </div>
      </div>
      <div className="panel">
        <div className="panel-title">Modules</div>
        <p className="panel-description">{tenant.entitlements.subscription.state === "none" ? "From the organisation's business template. It has no subscription, so its plan doesn't limit modules." : tenant.entitlements.subscription.state === "lapsed" ? "Its subscription has ended, so only core modules work." : "Switched on by the organisation, within what its subscription includes."}</p>
        {tenant.modules.length ? <div className="mod-list">{tenant.modules.map((m) => <div key={m.key} className="mod-row">
          <span className="onb-option-text"><strong>{m.name}</strong><small>{m.category.toLowerCase().replace(/_/g, " ")}</small></span><StatusBadge status={m.status === "ENABLED" ? "active" : m.status} /></div>)}</div>
          : <p className="panel-description">No template modules: this organisation predates templates, so every feature follows its switches above.</p>}
      </div>
    </section>

    <Notes tenantId={tenant.id} changed={tenant} />

    {can(admin, "tenants.enter") && tenant.status === "ACTIVE" && <SupportAccess tenant={tenant} run={run} reload={load} />}

    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title">Members</div>
      <div className="table-wrap"><table><thead><tr><th>Name</th><th>Role</th><th>Membership</th><th>Account</th><th>Since</th></tr></thead><tbody>
        {tenant.members.map((m) => <tr key={m.id}><td>{can(admin, "users.view") ? <Link className="text-link" href={`/platform/users/view?id=${m.userId}`}>{m.fullName}</Link> : m.fullName}<div className="muted" style={{ fontSize: 11 }}>{m.email}</div></td><td>{m.role.toLowerCase().replace(/_/g, " ")}</td><td><StatusBadge status={m.status} /></td><td><StatusBadge status={m.accountStatus} /></td><td>{day(m.createdAt)}</td></tr>)}
      </tbody></table></div>
    </section>

    <section className="panel">
      <div className="panel-title">Recent activity in this organisation</div>
      {tenant.recentActivity.length ? <div className="activity-list">{tenant.recentActivity.map((a) => <div className="activity-item" key={a.id}><div><div className="activity-text">{a.action.replace(/[._]/g, " ")}</div><div className="activity-time">{a.actor?.fullName ?? "System"} · {when(a.createdAt)}</div></div></div>)}</div> : <p className="panel-description">No activity recorded.</p>}
    </section>
  </>;
}

function StatusChange({ tenant, onChange }: { tenant: Tenant; onChange: (status: "ACTIVE" | "SUSPENDED", reason: string) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const target = tenant.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE";
  if (!open) return <button className={`button secondary ${target === "SUSPENDED" ? "danger-text" : ""}`} onClick={() => setOpen(true)}>{target === "SUSPENDED" ? "Suspend" : "Reactivate"}</button>;
  return <form className="admin-inline" onSubmit={(e: FormEvent) => { e.preventDefault(); onChange(target, reason.trim()); setOpen(false); setReason(""); }}>
    <input className="select-control" style={{ minWidth: 260 }} required minLength={5} maxLength={500} autoFocus placeholder={target === "SUSPENDED" ? "Reason (e.g. unpaid invoice, ticket #)" : "Reason for reactivating"} value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason" />
    <button className="button">{target === "SUSPENDED" ? "Suspend" : "Reactivate"}</button>
    <button type="button" className="button secondary" onClick={() => setOpen(false)}>Cancel</button>
  </form>;
}

function DetailsForm({ tenant, plans, onSave }: { tenant: Tenant; plans: Settings["plans"]; onSave: (body: Record<string, unknown>) => void }) {
  const [form, setForm] = useState({ name: tenant.name, industry: tenant.industry ?? "", timezone: tenant.timezone, planId: tenant.plan?.id ?? "" });
  const changed = form.name !== tenant.name || form.industry !== (tenant.industry ?? "") || form.timezone !== tenant.timezone || form.planId !== (tenant.plan?.id ?? "");
  return <form onSubmit={(e: FormEvent) => { e.preventDefault(); onSave({ name: form.name, industry: form.industry || null, timezone: form.timezone, planId: form.planId || null }); }}>
    <label className="field"><span>Name</span><input required minLength={2} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
    <label className="field"><span>Industry</span><input value={form.industry} onChange={(e) => setForm({ ...form, industry: e.target.value })} /></label>
    <label className="field"><span>Time zone</span><input required value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} /></label>
    <label className="field"><span>Plan</span><select value={form.planId} onChange={(e) => setForm({ ...form, planId: e.target.value })}>
      <option value="">No plan</option>{plans.filter((p) => p.active || p.id === tenant.plan?.id).map((p) => <option key={p.id} value={p.id}>{p.name} · {rupees(p.priceMonthlyPaise)}/month</option>)}</select></label>
    <button className="button" disabled={!changed}>Save changes</button>
  </form>;
}

function SupportAccess({ tenant, run, reload }: { tenant: Tenant; run: (a: () => Promise<unknown>, done: string) => Promise<boolean>; reload: () => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState(30);
  const [busy, setBusy] = useState(false);
  async function enter(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    const okay = await run(async () => {
      const grant = await api<{ organisationId: string }>(`/platform/tenants/${tenant.id}/access`, { method: "POST", body: JSON.stringify({ reason: reason.trim(), minutes }) });
      localStorage.setItem("zyva_organisation", grant.organisationId);
    }, "Access granted. Opening the workspace…");
    setBusy(false);
    if (okay) window.open("/dashboard", "_blank", "noopener");
    void reload();
  }
  return <section className="panel" style={{ marginBottom: 16 }}>
    <div className="panel-heading"><div><div className="panel-title">Support access</div><div className="panel-description">Open this organisation's workspace for a limited time. The reason and everything you do are recorded in its audit log, where its admins can see them.</div></div></div>
    <form className="admin-inline" onSubmit={enter}>
      <input className="select-control" style={{ minWidth: 300, flex: 1 }} required minLength={10} maxLength={500} placeholder="Why you need access (ticket number, request)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason for access" />
      <select className="select-control" style={{ width: 120 }} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} aria-label="Duration">{[15, 30, 60].map((m) => <option key={m} value={m}>{m} minutes</option>)}</select>
      <button className="button" disabled={busy || reason.trim().length < 10}><LogIn size={14} /> Open workspace</button>
    </form>
    {tenant.accessGrants.length > 0 && <div className="table-wrap" style={{ marginTop: 14 }}><table><thead><tr><th>Admin</th><th>Reason</th><th>Started</th><th>Ends</th><th /></tr></thead><tbody>
      {tenant.accessGrants.map((g) => <tr key={g.id}><td>{g.admin.fullName}</td><td>{g.reason}</td><td>{when(g.createdAt)}</td><td>{g.endedAt ? `Ended ${when(g.endedAt)}` : when(g.expiresAt)}</td>
        <td>{g.live && <button className="chip-button danger" onClick={() => void run(() => api(`/platform/tenants/${tenant.id}/access/${g.id}/end`, { method: "POST" }), "Access ended.").then(() => reload())}>End now</button>}</td></tr>)}
    </tbody></table></div>}
  </section>;
}

/** Why a feature is on or off, from the same rule the server enforces. */
function featureSource(tenant: Tenant, key: string) {
  const f = tenant.entitlements.features[key];
  if (!f) return "";
  const names = (f.modules ?? []).map((m) => tenant.modules.find((x) => x.key === m)?.name ?? m).join(" or ");
  if (f.source === "subscription") {
    if (tenant.entitlements.subscription.state === "lapsed") return "Off because the subscription has ended (core modules only)";
    return names ? `Off because the subscription doesn't include ${names}` : "Off because the subscription's plan doesn't include it";
  }
  if (f.source === "module") return `Off because its module (${names}) is not switched on`;
  if (f.source === "organisation_override") return "Set for this organisation";
  return `Platform default${names ? ` · needs ${names}` : ""}`;
}

type Run = (a: () => Promise<unknown>, done: string) => Promise<boolean>;

/** Plan limits, extra capacity granted by admins, and the registry's other limits. */
function Limits({ tenant, manage, run, reload }: { tenant: Tenant; manage: boolean; run: Run; reload: () => Promise<void> }) {
  const [registry, setRegistry] = useState<RegistryEntry[]>([]);
  const [adding, setAdding] = useState(false);
  useEffect(() => { api<{ data: RegistryEntry[] }>("/platform/entitlements/registry").then((r) => setRegistry(r.data.filter((e) => e.type !== "feature"))).catch(() => setRegistry([])); }, []);
  const { subscription: sub, entitlements } = tenant;
  const label = (key: string) => registry.find((e) => e.key === key)?.label ?? key;
  const unit = (key: string, n: number) => { const u = registry.find((e) => e.key === key)?.unit ?? ""; return `${n.toLocaleString()} ${u}${n === 1 || !u ? "" : u.endsWith("h") ? "es" : "s"}`; };

  return <div className="panel">
    <div className="panel-heading"><div className="panel-title">Plan and limits</div>
      {manage && tenant.status !== "DELETED" && !adding && <button className="chip-button" onClick={() => setAdding(true)}>Grant extra</button>}</div>
    <p className="panel-description">{entitlements.subscription.state === "in_force" ? <>From the subscription ({entitlements.subscription.plan?.name ?? "no plan"}).</>
      : entitlements.subscription.state === "lapsed" ? <>The subscription to {entitlements.subscription.plan?.name ?? "its plan"} has ended: its plan&apos;s limits without add-ons.</>
      : sub.plan ? <>Legacy plan: {sub.plan.name}{sub.plan.active ? "" : " (retired)"} · list price {rupees(sub.listPriceMonthlyPaise)}/month.</> : "No plan or subscription, so no limits (legacy)."} Nothing is invoiced yet.</p>
    {(registry.length ? registry.map((e) => e.key) : Object.keys(entitlements.limits)).map((key) => {
      const l = entitlements.limits[key];
      if (!l) return null;
      const used = entitlements.usage[key];
      const share = l.max ? Math.min(100, Math.round(((used ?? 0) / l.max) * 100)) : 0;
      const value = !l.enforced ? "Not enforced yet" : l.source === "no_plan" ? `${used?.toLocaleString() ?? "—"} · no limit (no plan)`
        : l.max === null ? `${used?.toLocaleString() ?? "—"} · no limit on the plan` : `${(used ?? 0).toLocaleString()} of ${l.max.toLocaleString()}`;
      return <div className={`limit-row ${l.enforced ? "" : "muted"}`} key={key}>
        <div className="limit-label"><span>{label(key)}</span><span>{value}</span></div>
        {l.enforced && l.max !== null && <div className="limit-bar" role="meter" aria-label={label(key)} aria-valuemin={0} aria-valuemax={l.max} aria-valuenow={used ?? 0}><span className={share >= 90 ? "high" : ""} style={{ width: `${share}%` }} /></div>}
        {l.enforced && ((l.extra ?? 0) > 0 || (l.addons ?? 0) > 0) && <div className="source-note">{l.planMax === null || l.planMax === undefined
          ? `${[(l.addons ?? 0) > 0 ? `${l.addons} from add-ons` : "", (l.extra ?? 0) > 0 ? `${l.extra} extra granted` : ""].filter(Boolean).join(", ")} (no effect while the plan has no limit)`
          : [`Plan ${l.planMax.toLocaleString()}`, (l.addons ?? 0) > 0 ? `${l.addons} from add-ons` : "", (l.extra ?? 0) > 0 ? `${l.extra} extra granted` : ""].filter(Boolean).join(" + ")}</div>}
      </div>;
    })}
    {adding && <GrantForm tenant={tenant} registry={registry} run={run} onDone={async (granted) => { setAdding(false); if (granted) await reload(); }} />}
    {tenant.limitOverrides.length > 0 && <div style={{ marginTop: 16 }}>
      <div className="panel-title" style={{ fontSize: 13 }}>Extra granted</div>
      <div className="activity-list">{tenant.limitOverrides.map((o) => <Override key={o.id} o={o} text={`+${unit(o.limitKey, o.extra)}`} manage={manage} tenantId={tenant.id} run={run} reload={reload} />)}</div>
    </div>}
  </div>;
}

function GrantForm({ tenant, registry, run, onDone }: { tenant: Tenant; registry: RegistryEntry[]; run: Run; onDone: (granted: boolean) => Promise<void> }) {
  const enforced = registry.filter((e) => e.enforced);
  const [form, setForm] = useState({ limitKey: enforced[0]?.key ?? "users", extra: "5", expiresAt: "", reason: "" });
  const [busy, setBusy] = useState(false);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    const okay = await run(() => api(`/platform/tenants/${tenant.id}/limit-overrides`, { method: "POST", body: JSON.stringify({
      limitKey: form.limitKey, extra: Number(form.extra), reason: form.reason.trim(), expiresAt: form.expiresAt ? new Date(`${form.expiresAt}T23:59:59`).toISOString() : null,
    }) }), "Extra capacity granted. It is recorded in the platform audit.");
    setBusy(false);
    if (okay) await onDone(true);
  }
  return <form className="grant-form" onSubmit={submit}>
    <div className="admin-form">
      <label className="field"><span>Limit</span><select value={form.limitKey} onChange={(e) => setForm({ ...form, limitKey: e.target.value })}>{enforced.map((e) => <option key={e.key} value={e.key}>{e.label}</option>)}</select></label>
      <label className="field"><span>Extra</span><input type="number" required min={1} max={1000000} value={form.extra} onChange={(e) => setForm({ ...form, extra: e.target.value })} /></label>
      <label className="field"><span>Until (optional)</span><input type="date" min={tomorrow} value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} /></label>
    </div>
    <label className="field"><span>Reason</span><input required minLength={5} maxLength={500} placeholder="e.g. seasonal staff, ticket 77" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
    <div className="admin-inline"><button className="button" disabled={busy || form.reason.trim().length < 5}>{busy ? "Granting…" : "Grant"}</button>
      <button type="button" className="button secondary" onClick={() => void onDone(false)}>Cancel</button></div>
  </form>;
}

function Override({ o, text, manage, tenantId, run, reload }: { o: Tenant["limitOverrides"][number]; text: string; manage: boolean; tenantId: string; run: Run; reload: () => Promise<void> }) {
  const [revoking, setRevoking] = useState(false);
  const [reason, setReason] = useState("");
  const until = o.expiresAt ? `until ${day(o.expiresAt)}` : "until revoked";
  return <div className="activity-item" style={{ alignItems: "flex-start" }}>
    <div style={{ flex: 1 }}>
      <div className="activity-text">{text} <StatusBadge status={o.state === "active" ? "active" : o.state === "expired" ? "expired" : "removed"} /> <span className="muted">{until}</span></div>
      <div className="activity-time">{o.reason} · {o.createdBy?.fullName ?? "Former admin"} · {when(o.createdAt)}</div>
      {o.revokedAt && <div className="activity-time">Revoked by {o.revokedBy?.fullName ?? "former admin"} · {when(o.revokedAt)} · {o.revokeReason}</div>}
      {revoking && <form className="admin-inline" style={{ marginTop: 8 }} onSubmit={(e: FormEvent) => { e.preventDefault(); void run(() => api(`/platform/tenants/${tenantId}/limit-overrides/${o.id}/revoke`, { method: "POST", body: JSON.stringify({ reason: reason.trim() }) }), "Extra capacity revoked.").then(async (okay) => { if (okay) await reload(); }); }}>
        <input className="select-control" required minLength={5} maxLength={500} autoFocus placeholder="Why revoke it now" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason for revoking" />
        <button className="button danger-text" disabled={reason.trim().length < 5}>Revoke</button><button type="button" className="button secondary" onClick={() => setRevoking(false)}>Cancel</button>
      </form>}
    </div>
    {manage && o.state === "active" && !revoking && <button className="chip-button danger" onClick={() => setRevoking(true)}>Revoke</button>}
  </div>;
}

function SupportOwner({ tenant, manage, onSave }: { tenant: Tenant; manage: boolean; onSave: (id: string | null) => void }) {
  const [owners, setOwners] = useState<Person[] | null>(null);
  useEffect(() => { if (manage) api<{ supportOwners: Person[] }>("/platform/tenants/filters").then((f) => setOwners(f.supportOwners)).catch(() => setOwners([])); }, [manage]);
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Support owner</div>
      <div className="panel-description">The admin who looks after this organisation. They must be able to see it.</div></div>
      {manage && owners ? <select className="select-control" style={{ width: 240 }} aria-label="Support owner" value={tenant.supportOwner?.id ?? ""} onChange={(e) => onSave(e.target.value || null)}>
        <option value="">Unassigned</option>{[...owners, ...(tenant.supportOwner && !owners.some((o) => o.id === tenant.supportOwner!.id) ? [tenant.supportOwner] : [])].map((o) => <option key={o.id} value={o.id}>{o.fullName}</option>)}</select>
        : <strong>{tenant.supportOwner?.fullName ?? "Unassigned"}</strong>}
    </div>
  </section>;
}

/** Internal notes and the support timeline. Notes are never shown to the organisation. */
function Notes({ tenantId, changed }: { tenantId: string; changed: unknown }) {
  const admin = usePlatformAdmin();
  const [items, setItems] = useState<TimelineItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);
  const [busy, setBusy] = useState(false);
  const { run, banner } = useNotice();

  const load = useCallback(async (before?: string) => {
    const page = await api<Timeline>(`/platform/tenants/${tenantId}/timeline${before ? `?before=${encodeURIComponent(before)}` : ""}`);
    setItems((current) => before ? [...current, ...page.data] : page.data); setNext(page.nextBefore);
  }, [tenantId]);
  // Reload when the organisation changes on this page (status, plan, support owner), so the timeline shows it.
  useEffect(() => { void load(); }, [load, changed]);

  async function add(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    const okay = await run(() => api(`/platform/tenants/${tenantId}/notes`, { method: "POST", body: JSON.stringify({ body: body.trim(), pinned }) }), "Note added.");
    if (okay) { setBody(""); setPinned(false); await load(); }
    setBusy(false);
  }
  const mine = (item: TimelineItem) => item.actor?.id === admin?.user.id;
  const canPin = (item: TimelineItem) => mine(item) || can(admin, "tenants.manage");
  const canDelete = (item: TimelineItem) => mine(item) || Boolean(admin?.superAdmin);
  const pinnedNotes = items.filter((i) => i.kind === "note" && i.pinned);

  return <section className="panel" style={{ marginBottom: 16 }}>
    {banner}
    <div className="panel-title">Notes and timeline</div>
    <p className="panel-description">Internal to the admin team; the organisation never sees these.</p>
    <form onSubmit={add} style={{ marginBottom: 14 }}>
      <label className="field"><span>New note</span><textarea rows={3} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Call notes, context for the next person, follow-ups" /></label>
      <div className="admin-inline"><label className="admin-inline"><input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} /> Pin to the top</label>
        <button className="button" disabled={busy || !body.trim()}>{busy ? "Saving…" : "Add note"}</button></div>
    </form>
    {pinnedNotes.length > 0 && <div className="note-pinned">{pinnedNotes.map((n) => <NoteItem key={`p-${n.id}`} item={n} />)}</div>}
    {items.some((i) => !i.pinned) ? <div className="activity-list">{items.filter((i) => !i.pinned).map((i) => i.kind === "note" ? <NoteItem key={i.id} item={i} /> :
      <div className="activity-item" key={i.id}><div><div className="activity-text">{actionLabel(i.action)}{typeof i.metadata?.reason === "string" ? ` — ${i.metadata.reason}` : ""}</div><div className="activity-time">{i.actor?.fullName ?? "System"} · {when(i.at)}</div></div></div>)}</div>
      : !pinnedNotes.length && <p className="panel-description">Nothing yet.</p>}
    {next && <button className="button secondary" style={{ marginTop: 12 }} onClick={() => void load(next)}>Older</button>}
  </section>;

  function NoteItem({ item }: { item: TimelineItem }) {
    return <div className="activity-item note-item">
      <div style={{ flex: 1 }}><div className="activity-text note-body">{item.body}</div><div className="activity-time">Note · {item.actor?.fullName ?? "Former admin"} · {when(item.at)}{item.pinned ? " · pinned" : ""}</div></div>
      <div className="admin-inline">
        {canPin(item) && <button className="chip-button" aria-label={item.pinned ? "Unpin note" : "Pin note"} onClick={() => void run(() => api(`/platform/tenants/${tenantId}/notes/${item.id}`, { method: "PATCH", body: JSON.stringify({ pinned: !item.pinned }) }), item.pinned ? "Note unpinned." : "Note pinned.").then(() => load())}>{item.pinned ? <PinOff size={13} /> : <Pin size={13} />}</button>}
        {canDelete(item) && <button className="chip-button danger" aria-label="Delete note" onClick={() => { if (window.confirm("Delete this note? This cannot be undone.")) void run(() => api(`/platform/tenants/${tenantId}/notes/${item.id}`, { method: "DELETE" }), "Note deleted.").then(() => load()); }}><Trash2 size={13} /></button>}
      </div>
    </div>;
  }
}
