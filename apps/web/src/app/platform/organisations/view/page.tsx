"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { ArrowLeft, LogIn } from "lucide-react";
import { Metric, PlatformShell, StatusBadge, can, day, rupees, usePlatformAdmin, useNotice, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Tenant = {
  id: string; name: string; status: "ACTIVE" | "SUSPENDED" | "DELETED"; timezone: string; industry: string | null; gstin: string | null; createdAt: string; branches: number;
  plan: { id: string; name: string; priceMonthlyPaise: number; maxUsers: number | null; maxCustomers: number | null } | null;
  features: { effective: Record<string, boolean>; overrides: Record<string, boolean>; defaults: Record<string, boolean> };
  usage: { users: number; customers: number; openLeads: number; messagesThisMonth: number };
  members: Array<{ id: string; role: string; status: string; createdAt: string; userId: string; fullName: string; email: string; accountStatus: string }>;
  accessGrants: Array<{ id: string; admin: { fullName: string; email: string }; reason: string; createdAt: string; expiresAt: string; endedAt: string | null; live: boolean }>;
  recentActivity: Array<{ id: string; action: string; objectType: string; createdAt: string; actor: { fullName: string; email: string } | null }>;
};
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
        <p className="panel-description">"Default" follows the platform setting. Business-template modules can also switch features off.</p>
        <div className="mod-list">{settings.features.map((f) => {
          const override = tenant.features.overrides[f.key];
          return <div key={f.key} className="mod-row">
            <span className="onb-option-text"><strong>{f.label} <span className={`badge ${tenant.features.effective[f.key] ? "green" : ""}`}>{tenant.features.effective[f.key] ? "on" : "off"}</span></strong><small>{f.description}</small></span>
            {manage ? <select className="select-control" style={{ width: 130 }} aria-label={`${f.label} for this organisation`} value={override === undefined ? "" : override ? "on" : "off"}
              onChange={(e) => void update({ features: { [f.key]: e.target.value === "" ? null : e.target.value === "on" } }, `${f.label}: ${e.target.value || "default"}.`)}>
              <option value="">Default ({tenant.features.defaults[f.key] ? "on" : "off"})</option><option value="on">On</option><option value="off">Off</option></select> : null}
          </div>;
        })}</div>
      </div>
    </section>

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
