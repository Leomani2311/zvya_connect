"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { PlatformShell, StatusBadge, day, rupees, useNotice } from "@/components/platform-shell";
import { api } from "@/lib/api";
import { PlaceholderBadge, priceText, type CataloguePrice } from "@/components/catalogue";

type Kind = "PLAN" | "MODULE" | "BUNDLE" | "ADDON";
type Price = CataloguePrice;
type Item = { id: string; kind: Kind; code: string; name: string; description: string; status: string; placeholder: boolean; prices: Price[]; publishedVersion: number | null; draftVersion: number | null };
type Discount = { id: string; code: string; name: string; kind: "PERCENT" | "FIXED"; value: number; appliesTo: string[]; validFrom: string; validTo: string | null; maxRedemptions: number | null; status: string; placeholder: boolean };

const TABS = [["PLAN", "Plans"], ["MODULE", "Modules"], ["BUNDLE", "Bundles"], ["ADDON", "Add-ons"], ["DISCOUNT", "Discounts"]] as const;
const HINTS: Record<Kind, string> = {
  PLAN: "Base packages: the modules, features and limits a subscription starts with.",
  MODULE: "Modules sold on their own, on top of a plan.",
  BUNDLE: "Several modules together at one price.",
  ADDON: "Extra capacity: one limit raised by a fixed amount.",
};


export default function CataloguePage() {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("PLAN");
  return <PlatformShell title="Plans & pricing" eyebrow="Catalogue" permission="plans.manage">
    <p className="panel-description" style={{ marginBottom: 14 }}>What Zyva will sell. An organisation gets these only through a subscription (on its page). Organisations without one still use the limits under Plans &amp; settings. Entries marked placeholder are sample data.</p>
    <nav className="admin-tabs" role="tablist">{TABS.map(([k, l]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "active" : ""} onClick={() => setTab(k)}>{l}</button>)}</nav>
    {tab === "DISCOUNT" ? <Discounts /> : <Items kind={tab} key={tab} />}
  </PlatformShell>;
}

function Items({ kind }: { kind: Kind }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => api<{ data: Item[] }>(`/platform/catalogue/items?kind=${kind}`).then((r) => setItems(r.data)).catch((e) => setError(e instanceof Error ? e.message : "Could not load the catalogue")), [kind]);
  useEffect(() => { void load(); }, [load]);

  if (error) return <div className="error-box" role="alert">{error}</div>;
  return <section className="panel">
    <div className="panel-heading"><div className="panel-description">{HINTS[kind]}</div>
      <button className="button" onClick={() => setCreating(!creating)}><Plus size={15} /> New</button></div>
    {creating && <CreateItem kind={kind} />}
    {!items ? <p className="panel-description" role="status">Loading…</p> : !items.length ? <p className="panel-description">Nothing here yet.</p> :
      <div className="table-wrap"><table><thead><tr><th>Name</th><th>Status</th><th>Version</th><th>Current prices</th></tr></thead><tbody>
        {items.map((i) => <tr key={i.id}>
          <td><Link className="text-link" href={`/platform/catalogue/view?id=${i.id}`}><strong>{i.name}</strong></Link> {i.placeholder && <PlaceholderBadge />}<div className="muted" style={{ fontSize: 11 }}><code>{i.code}</code> · {i.description}</div></td>
          <td><StatusBadge status={i.status} /></td>
          <td>{i.publishedVersion ? `v${i.publishedVersion}` : "Unpublished"}{i.draftVersion ? <span className="muted"> · draft v{i.draftVersion}</span> : null}</td>
          <td>{i.prices.length ? i.prices.map((p) => <div key={p.id}>{priceText(p)}</div>) : <span className="muted">No price</span>}</td>
        </tr>)}
      </tbody></table></div>}
  </section>;
}

function CreateItem({ kind }: { kind: Kind }) {
  const [form, setForm] = useState({ code: "", name: "", description: "", placeholder: false });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const created = await api<{ id: string }>("/platform/catalogue/items", { method: "POST", body: JSON.stringify({ kind, ...form }) });
      window.location.href = `/platform/catalogue/view?id=${created.id}`;
    } catch (e) { setError(e instanceof Error ? e.message : "Could not create it"); setBusy(false); }
  }
  return <form onSubmit={submit} style={{ margin: "12px 0 16px" }}>
    <div className="admin-form">
      <label className="field"><span>Name</span><input required minLength={2} maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value, code: form.code || "" })} /></label>
      <label className="field"><span>Code (never changes)</span><input required pattern="[a-z][a-z0-9-]{1,39}" title="Lower-case letters, digits and hyphens" placeholder="e.g. growth" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toLowerCase() })} /></label>
      <label className="field"><span>Description</span><input maxLength={400} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
    </div>
    <label className="admin-inline" style={{ marginBottom: 10 }}><input type="checkbox" checked={form.placeholder} onChange={(e) => setForm({ ...form, placeholder: e.target.checked })} /> Placeholder (sample data, cannot be activated)</label>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 10 }}>{error}</div>}
    <button className="button" disabled={busy}>{busy ? "Creating…" : "Create draft"}</button>
  </form>;
}

function Discounts() {
  const [rows, setRows] = useState<Discount[] | null>(null);
  const [creating, setCreating] = useState(false);
  const { run, banner } = useNotice();
  const load = useCallback(() => api<{ data: Discount[] }>("/platform/catalogue/discounts").then((r) => setRows(r.data)), []);
  useEffect(() => { void load(); }, [load]);
  const patch = (d: Discount, body: Record<string, unknown>, done: string) => run(() => api(`/platform/catalogue/discounts/${d.id}`, { method: "PATCH", body: JSON.stringify(body) }), done).then(() => load());

  return <section className="panel">
    {banner}
    <div className="panel-heading"><div className="panel-description">Discount codes. The amount and what it applies to are fixed once created; redemptions are counted once subscriptions exist.</div>
      <button className="button" onClick={() => setCreating(!creating)}><Plus size={15} /> New</button></div>
    {creating && <CreateDiscount onDone={async () => { setCreating(false); await load(); }} />}
    {!rows ? <p className="panel-description" role="status">Loading…</p> : !rows.length ? <p className="panel-description">No discounts.</p> :
      <div className="table-wrap"><table><thead><tr><th>Code</th><th>Amount</th><th>Applies to</th><th>Valid</th><th>Status</th><th /></tr></thead><tbody>
        {rows.map((d) => <tr key={d.id}>
          <td><strong><code>{d.code}</code></strong> {d.placeholder && <PlaceholderBadge />}<div className="muted" style={{ fontSize: 11 }}>{d.name}</div></td>
          <td>{d.kind === "PERCENT" ? `${d.value / 100}% off` : `${rupees(d.value)} off`}</td>
          <td>{d.appliesTo.length ? d.appliesTo.join(", ") : "Everything"}</td>
          <td>{day(d.validFrom)} – {d.validTo ? day(d.validTo) : "no end"}{d.maxRedemptions ? <div className="muted" style={{ fontSize: 11 }}>up to {d.maxRedemptions.toLocaleString()} uses</div> : null}</td>
          <td><StatusBadge status={d.status} /></td>
          <td className="admin-inline">
            {d.placeholder && <button className="chip-button" onClick={() => void patch(d, { placeholder: false }, "Marked as real data.")}>Mark real</button>}
            {d.status !== "ACTIVE" && !d.placeholder && <button className="chip-button" onClick={() => void patch(d, { status: "ACTIVE" }, `${d.code} activated.`)}>Activate</button>}
            {d.status !== "ARCHIVED" && <button className="chip-button danger" onClick={() => void patch(d, { status: "ARCHIVED" }, `${d.code} archived.`)}>Archive</button>}
          </td>
        </tr>)}
      </tbody></table></div>}
  </section>;
}

function CreateDiscount({ onDone }: { onDone: () => Promise<void> }) {
  const [form, setForm] = useState({ code: "", name: "", kind: "PERCENT" as "PERCENT" | "FIXED", amount: "10", appliesTo: "", validTo: "", maxRedemptions: "", placeholder: false });
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setError("");
    const amount = Number(form.amount);
    try {
      await api("/platform/catalogue/discounts", { method: "POST", body: JSON.stringify({
        code: form.code, name: form.name, kind: form.kind, value: Math.round(amount * 100), placeholder: form.placeholder,
        appliesTo: form.appliesTo.split(",").map((c) => c.trim()).filter(Boolean),
        validTo: form.validTo ? new Date(`${form.validTo}T23:59:59`).toISOString() : null,
        maxRedemptions: form.maxRedemptions ? Number(form.maxRedemptions) : null,
      }) });
      await onDone();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not create the discount"); }
  }
  return <form onSubmit={submit} style={{ margin: "12px 0 16px" }}>
    <div className="admin-form">
      <label className="field"><span>Code</span><input required pattern="[A-Za-z0-9][A-Za-z0-9_-]{2,39}" placeholder="LAUNCH20" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })} /></label>
      <label className="field"><span>Name</span><input required minLength={2} maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
      <label className="field"><span>Type</span><select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as "PERCENT" | "FIXED" })}><option value="PERCENT">Percentage</option><option value="FIXED">Fixed amount (₹)</option></select></label>
      <label className="field"><span>{form.kind === "PERCENT" ? "Percent off" : "Rupees off"}</span><input type="number" required min={0.01} max={form.kind === "PERCENT" ? 100 : 10_000_000} step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
      <label className="field"><span>Applies to (item codes, comma-separated; empty: all)</span><input value={form.appliesTo} onChange={(e) => setForm({ ...form, appliesTo: e.target.value })} /></label>
      <label className="field"><span>Ends (optional)</span><input type="date" value={form.validTo} onChange={(e) => setForm({ ...form, validTo: e.target.value })} /></label>
      <label className="field"><span>Maximum uses (optional)</span><input type="number" min={1} value={form.maxRedemptions} onChange={(e) => setForm({ ...form, maxRedemptions: e.target.value })} /></label>
    </div>
    <label className="admin-inline" style={{ marginBottom: 10 }}><input type="checkbox" checked={form.placeholder} onChange={(e) => setForm({ ...form, placeholder: e.target.checked })} /> Placeholder</label>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 10 }}>{error}</div>}
    <button className="button">Create discount</button>
  </form>;
}
