"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { PlatformShell, can, rupees, usePlatformAdmin, useNotice } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Plan = { id: string; code: string; name: string; priceMonthlyPaise: number; maxUsers: number | null; maxCustomers: number | null; active: boolean; organisations: number };
type Settings = {
  features: Array<{ key: string; label: string; description: string; enabledByDefault: boolean }>; registrationOpen: boolean; plans: Plan[];
  trial: { days: number; planItemId: string | null; plan: { id: string; name: string } | null; options: Array<{ id: string; code: string; name: string }> };
};

export default function SettingsPage() {
  return <PlatformShell title="Plans & settings" eyebrow="Platform" permission="tenants.view"><PlatformSettings /></PlatformShell>;
}

function PlatformSettings() {
  const admin = usePlatformAdmin();
  const [data, setData] = useState<Settings | null>(null);
  const [planForm, setPlanForm] = useState<null | { id: string; code: string; name: string; price: string; maxUsers: string; maxCustomers: string; active: boolean }>(null);
  const { run, banner } = useNotice();
  const load = useCallback(async () => setData(await api<Settings>("/platform/settings")), []);
  useEffect(() => { void load().catch(() => undefined); }, [load]);
  const settingsOk = can(admin, "settings.manage");
  const plansOk = can(admin, "plans.manage");
  const patch = (body: Record<string, unknown>, done: string) => run(async () => { await api("/platform/settings", { method: "PATCH", body: JSON.stringify(body) }); await load(); }, done);

  async function savePlan(event: FormEvent) {
    event.preventDefault(); if (!planForm) return;
    const body = { code: planForm.code, name: planForm.name, priceMonthlyPaise: Math.round(Number(planForm.price) * 100), maxUsers: planForm.maxUsers ? Number(planForm.maxUsers) : null, maxCustomers: planForm.maxCustomers ? Number(planForm.maxCustomers) : null, active: planForm.active };
    const okay = await run(async () => { await api(planForm.id ? `/platform/plans/${planForm.id}` : "/platform/plans", { method: planForm.id ? "PATCH" : "POST", body: JSON.stringify(body) }); await load(); }, `${planForm.name} saved.`);
    if (okay) setPlanForm(null);
  }

  if (!data) return <div className="panel" role="status">Loading settings…</div>;
  return <>
    {banner}
    <section className="content-grid">
      <div className="panel">
        <div className="panel-title">Sign-up</div>
        <div className="mod-row"><span className="onb-option-text"><strong>New accounts and organisations</strong><small>When closed, nobody can sign up or create an organisation through onboarding. Invitations still work.</small></span>
          <input type="checkbox" className="onb-switch" disabled={!settingsOk} checked={data.registrationOpen} onChange={() => void patch({ registrationOpen: !data.registrationOpen }, data.registrationOpen ? "Sign-up closed." : "Sign-up opened.")} aria-label="Sign-up open" /></div>
        <div className="panel-title" style={{ marginTop: 18 }}>Free trial</div>
        <p className="panel-description">Organisations that sign up get {data.trial.days} days of this plan, with no card. When it ends they keep core modules and their data. Only active plans that aren&apos;t placeholders can be chosen (Plans &amp; pricing).</p>
        {data.trial.planItemId && !data.trial.plan && <p className="panel-description danger-text">The chosen plan can no longer be sold, so no trials start. Choose another.</p>}
        <label className="field"><span>Trial plan</span>
          <select disabled={!settingsOk} value={data.trial.plan?.id ?? ""} onChange={(e) => void patch({ trialPlanItemId: e.target.value || null }, e.target.value ? `New organisations now get a ${data.trial.days}-day trial of ${data.trial.options.find((o) => o.id === e.target.value)?.name}.` : "New organisations no longer get a trial.")}>
            <option value="">No trial (legacy rules)</option>
            {data.trial.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select></label>
      </div>
      <div className="panel">
        <div className="panel-title">Feature defaults</div>
        <p className="panel-description">For every organisation, unless switched on or off for one organisation.</p>
        <div className="mod-list">{data.features.map((f) => <div key={f.key} className="mod-row"><span className="onb-option-text"><strong>{f.label}</strong><small>{f.description}</small></span>
          <input type="checkbox" className="onb-switch" disabled={!settingsOk} checked={f.enabledByDefault} onChange={() => { if (!f.enabledByDefault || window.confirm(`Switch ${f.label} off for every organisation that has no setting of its own?`)) void patch({ featureDefaults: { [f.key]: !f.enabledByDefault } }, `${f.label} ${f.enabledByDefault ? "off" : "on"} by default.`); }} aria-label={f.label} /></div>)}</div>
      </div>
    </section>
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Plans</div><div className="panel-description">Monthly list price and limits. Organisations over a limit can't add more until they move up. Subscriptions and invoicing come with Billing.</div></div>
        {plansOk && <button className="button secondary" onClick={() => setPlanForm({ id: "", code: "", name: "", price: "0", maxUsers: "", maxCustomers: "", active: true })}><Plus size={14} /> New plan</button>}</div>
      {planForm && <form onSubmit={savePlan} className="admin-form" style={{ alignItems: "end", marginBottom: 12 }}>
        <label className="field"><span>Name</span><input required minLength={2} value={planForm.name} onChange={(e) => setPlanForm({ ...planForm, name: e.target.value })} /></label>
        <label className="field"><span>Code</span><input required pattern="[a-z0-9][a-z0-9-]{1,39}" value={planForm.code} onChange={(e) => setPlanForm({ ...planForm, code: e.target.value.toLowerCase() })} /></label>
        <label className="field"><span>Price per month (₹)</span><input required type="number" min={0} step="0.01" value={planForm.price} onChange={(e) => setPlanForm({ ...planForm, price: e.target.value })} /></label>
        <label className="field"><span>Team members</span><input type="number" min={1} placeholder="No limit" value={planForm.maxUsers} onChange={(e) => setPlanForm({ ...planForm, maxUsers: e.target.value })} /></label>
        <label className="field"><span>Customers</span><input type="number" min={1} placeholder="No limit" value={planForm.maxCustomers} onChange={(e) => setPlanForm({ ...planForm, maxCustomers: e.target.value })} /></label>
        <label className="field"><span>Offered</span><select value={planForm.active ? "1" : "0"} onChange={(e) => setPlanForm({ ...planForm, active: e.target.value === "1" })}><option value="1">Yes</option><option value="0">No (existing organisations keep it)</option></select></label>
        <div className="mod-actions" style={{ marginBottom: 16 }}><button className="button">Save plan</button><button type="button" className="button secondary" onClick={() => setPlanForm(null)}>Cancel</button></div>
      </form>}
      <div className="table-wrap"><table><thead><tr><th>Plan</th><th>Price / month</th><th>Team members</th><th>Customers</th><th>Organisations</th><th>Offered</th><th /></tr></thead><tbody>
        {data.plans.map((p) => <tr key={p.id}><td><strong>{p.name}</strong><div className="muted" style={{ fontSize: 11 }}>{p.code}</div></td><td>{rupees(p.priceMonthlyPaise)}</td><td>{p.maxUsers ?? "No limit"}</td><td>{p.maxCustomers?.toLocaleString() ?? "No limit"}</td><td>{p.organisations}</td><td>{p.active ? "Yes" : "No"}</td>
          <td>{plansOk && <button className="chip-button" onClick={() => setPlanForm({ id: p.id, code: p.code, name: p.name, price: String(p.priceMonthlyPaise / 100), maxUsers: p.maxUsers ? String(p.maxUsers) : "", maxCustomers: p.maxCustomers ? String(p.maxCustomers) : "", active: p.active })}>Edit</button>}</td></tr>)}
        {!data.plans.length && <tr><td colSpan={7} className="muted">No plans yet.</td></tr>}
      </tbody></table></div>
    </section>
    {settingsOk && <InvoiceSeller run={run} />}
  </>;
}

type SellerForm = { legalName: string; gstin: string; addressLine1: string; addressLine2: string; city: string; stateCode: string; postalCode: string; sac: string; invoicePrefix: string; creditNotePrefix: string; email: string };
type SellerView = { seller: Partial<SellerForm> | null; complete: boolean; updatedAt: string | null; states: Record<string, string> };
const EMPTY_SELLER: SellerForm = { legalName: "", gstin: "", addressLine1: "", addressLine2: "", city: "", stateCode: "", postalCode: "", sac: "998314", invoicePrefix: "ZC", creditNotePrefix: "", email: "" };

/** Zyva's details as supplier on GST invoices (settings.manage). Until complete, no payment can be taken. */
function InvoiceSeller({ run }: { run: (action: () => Promise<unknown>, done: string) => Promise<boolean> }) {
  const [view, setView] = useState<SellerView | null>(null);
  const [form, setForm] = useState<SellerForm>(EMPTY_SELLER);
  const load = useCallback(async () => {
    const v = await api<SellerView>("/platform/billing/seller");
    setView(v); setForm({ ...EMPTY_SELLER, ...Object.fromEntries(Object.entries(v.seller ?? {}).map(([k, val]) => [k, val ?? ""])) });
  }, []);
  useEffect(() => { void load().catch(() => undefined); }, [load]);
  if (!view) return null;
  const set = (key: keyof SellerForm, upper = false) => (e: { target: { value: string } }) => setForm({ ...form, [key]: upper ? e.target.value.toUpperCase() : e.target.value });

  async function save(event: FormEvent) {
    event.preventDefault(); if (!view) return;
    const seller = { ...form, addressLine2: form.addressLine2.trim() || undefined, email: form.email.trim() || undefined, creditNotePrefix: form.creditNotePrefix.trim() || undefined };
    await run(async () => { await api("/platform/billing/seller", { method: "PUT", body: JSON.stringify({ seller, basedOn: view.updatedAt }) }); await load(); }, "Invoice details saved. New invoices use them.");
  }

  return <section className="panel">
    <div className="panel-title">Invoice details</div>
    <p className="panel-description">Zyva&apos;s details as the supplier on every GST invoice. Each payment gets an invoice at once, and issued invoices never change.</p>
    {!view.complete && <p className="setup-notice" role="status">Not set up yet, so no payment can be taken, online or recorded</p>}
    <form onSubmit={save} className="grant-form">
      <div className="admin-form">
        <label className="field"><span>Legal name</span><input required minLength={2} maxLength={200} value={form.legalName} onChange={set("legalName")} /></label>
        <label className="field"><span>GSTIN</span><input required maxLength={15} spellCheck={false} value={form.gstin} onChange={(e) => setForm({ ...form, gstin: e.target.value.toUpperCase(), stateCode: view.states[e.target.value.slice(0, 2)] ? e.target.value.slice(0, 2) : form.stateCode })} /></label>
        <label className="field"><span>Invoice email (optional)</span><input type="email" maxLength={200} value={form.email} onChange={set("email")} /></label>
      </div>
      <div className="admin-form">
        <label className="field"><span>Address</span><input required minLength={3} maxLength={200} value={form.addressLine1} onChange={set("addressLine1")} /></label>
        <label className="field"><span>Address line 2 (optional)</span><input maxLength={200} value={form.addressLine2} onChange={set("addressLine2")} /></label>
      </div>
      <div className="admin-form">
        <label className="field"><span>City</span><input required minLength={2} maxLength={100} value={form.city} onChange={set("city")} /></label>
        <label className="field"><span>PIN code</span><input required inputMode="numeric" pattern="[1-9][0-9]{5}" maxLength={6} value={form.postalCode} onChange={set("postalCode")} /></label>
        <label className="field"><span>State</span><select required value={form.stateCode} onChange={set("stateCode")}>
          <option value="">Choose</option>
          {Object.entries(view.states).sort((a, b) => a[1].localeCompare(b[1])).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select></label>
      </div>
      <div className="admin-form fit">
        <label className="field"><span>SAC on invoice lines</span><input required pattern="99[0-9]{4}" maxLength={6} value={form.sac} onChange={set("sac")} /></label>
        <label className="field"><span>Invoice number prefix</span><input required pattern="[A-Za-z0-9]{1,4}" maxLength={4} value={form.invoicePrefix} onChange={set("invoicePrefix", true)} /></label>
        <label className="field"><span>Credit note prefix</span><input pattern="[A-Za-z0-9]{1,4}" maxLength={4} placeholder={form.invoicePrefix.length <= 2 ? `${form.invoicePrefix}CN` : "CN"} value={form.creditNotePrefix} onChange={set("creditNotePrefix", true)} /></label>
      </div>
      <p className="panel-description form-note">Numbers run per financial year, such as {form.invoicePrefix || "ZC"}/26-27/00001, and credit notes in their own series. A new prefix starts with the next financial year&apos;s series. Check the SAC with your accountant.</p>
      <div className="admin-inline"><button className="button">Save invoice details</button></div>
    </form>
  </section>;
}
