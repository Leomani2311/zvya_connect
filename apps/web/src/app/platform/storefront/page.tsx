"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { PlatformShell, rupees, useNotice } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Kind = "PLAN" | "MODULE" | "BUNDLE" | "ADDON";
type ItemConfig = { itemId: string; recommended: boolean; badge: string; highlights: string[] };
type Config = {
  enabled: boolean; headline: string; description: string; termsNote: string;
  intervals: "MONTHLY" | "ANNUAL" | "BOTH"; annualSavingsLabel: string;
  checkout: "SELF_SERVE" | "CONTACT_SALES"; contactEmail: string; gstRateBasisPoints: number;
  payments: { enabled: boolean; mode: "TEST" | "LIVE" }; items: ItemConfig[];
};
type Quote = { interval: "MONTHLY" | "ANNUAL"; totalPaise: number; netPaise: number; gstPaise: number };
type View = {
  config: Config; updatedAt: string | null;
  options: Array<{ id: string; kind: Kind; code: string; name: string; intervals: string[] }>;
  preview: Array<{ itemId: string; name: string; kind: Kind; recommended: boolean; quotes: Quote[]; annualSavingsPaise: number | null }>;
  hidden: Array<{ itemId: string; name: string | null; reason: string }>;
  cashfree: { TEST: boolean; LIVE: boolean };
};
const KIND: Record<Kind, string> = { PLAN: "Plan", MODULE: "Module", BUNDLE: "Bundle", ADDON: "Add-on" };

/** How the subscription page looks to customers (Plan & billing). Prices come from Plans & pricing. */
export default function StorefrontPage() {
  return <PlatformShell title="Subscription page" eyebrow="Catalogue" permission="plans.manage"><Editor /></PlatformShell>;
}

function Editor() {
  const [view, setView] = useState<View | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [busy, setBusy] = useState(false);
  const { run, banner, setError } = useNotice();
  const load = useCallback(async () => {
    try { const v = await api<View>("/platform/storefront"); setView(v); setConfig(v.config); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load the subscription page"); }
  }, [setError]);
  useEffect(() => { void load(); }, [load]);
  if (!view || !config) return <>{banner}<div className="panel" role="status">Loading…</div></>;

  const set = <K extends keyof Config>(key: K, value: Config[K]) => setConfig({ ...config, [key]: value });
  const setItem = (index: number, patch: Partial<ItemConfig>) => set("items", config.items.map((i, n) => n === index ? { ...i, ...patch } : patch.recommended ? { ...i, recommended: false } : i));
  const move = (index: number, by: number) => { const items = [...config.items]; const [x] = items.splice(index, 1); items.splice(index + by, 0, x!); set("items", items); };
  const option = (id: string) => view.options.find((o) => o.id === id);
  const unused = view.options.filter((o) => !config.items.some((i) => i.itemId === o.id));
  const dirty = JSON.stringify(config) !== JSON.stringify(view.config);
  const keysMissing = config.payments.enabled && !view.cashfree[config.payments.mode];

  async function save() {
    setBusy(true);
    const okay = await run(async () => { const v = await api<View>("/platform/storefront", { method: "PUT", body: JSON.stringify({ config, basedOn: view!.updatedAt }) }); setView(v); setConfig(v.config); }, "Subscription page saved. Customers see it now.");
    setBusy(false);
    if (!okay) return;
  }

  return <>
    {banner}
    <p className="panel-description" style={{ marginBottom: 14 }}>What customers see under Plan &amp; billing. Prices come from Plans &amp; pricing; totals with GST are worked out on the server.</p>
    <section className="content-grid">
      <div className="panel">
        <div className="mod-row"><span className="onb-option-text"><strong>Show plans to customers</strong><small>When off, customers see their own subscription only and are asked to contact Zyva.</small></span>
          <input type="checkbox" className="onb-switch" checked={config.enabled} onChange={() => set("enabled", !config.enabled)} aria-label="Show plans to customers" /></div>
        <label className="field"><span>Headline</span><input maxLength={120} value={config.headline} onChange={(e) => set("headline", e.target.value)} /></label>
        <label className="field"><span>Description</span><textarea maxLength={600} rows={3} value={config.description} onChange={(e) => set("description", e.target.value)} /></label>
        <label className="field"><span>Note under the plans (terms, GST, refunds)</span><textarea maxLength={600} rows={2} value={config.termsNote} onChange={(e) => set("termsNote", e.target.value)} /></label>
      </div>
      <div className="panel">
        <div className="panel-title">Billing options</div>
        <div className="admin-form">
          <label className="field"><span>Billing periods</span><select value={config.intervals} onChange={(e) => set("intervals", e.target.value as Config["intervals"])}>
            <option value="BOTH">Monthly and yearly</option><option value="MONTHLY">Monthly only</option><option value="ANNUAL">Yearly only</option></select></label>
          <label className="field"><span>Yearly savings label</span><input maxLength={40} placeholder="e.g. 2 months free" disabled={config.intervals === "MONTHLY"} value={config.annualSavingsLabel} onChange={(e) => set("annualSavingsLabel", e.target.value)} /></label>
          <label className="field"><span>GST rate (%)</span><input type="number" min={0} max={50} step={0.01} value={config.gstRateBasisPoints / 100} onChange={(e) => set("gstRateBasisPoints", Math.round(Number(e.target.value) * 100))} /></label>
        </div>
        <label className="field"><span>How customers change plan</span><select value={config.checkout} onChange={(e) => set("checkout", e.target.value as Config["checkout"])}>
          <option value="CONTACT_SALES">They contact us</option><option value="SELF_SERVE">They pay online themselves</option></select></label>
        {config.checkout === "CONTACT_SALES" && <label className="field"><span>Contact email</span><input type="email" maxLength={200} value={config.contactEmail} onChange={(e) => set("contactEmail", e.target.value)} /></label>}
        <div className="panel-title" style={{ marginTop: 14 }}>Online payment (Cashfree)</div>
        <div className="mod-row"><span className="onb-option-text"><strong>Take payments online</strong><small>Keys are set on the server, never here. Test: {view.cashfree.TEST ? "keys set" : "no keys"} · Live: {view.cashfree.LIVE ? "keys set" : "no keys"}.</small></span>
          <input type="checkbox" className="onb-switch" checked={config.payments.enabled} onChange={() => set("payments", { ...config.payments, enabled: !config.payments.enabled })} aria-label="Take payments online" /></div>
        <label className="field"><span>Mode</span><select value={config.payments.mode} onChange={(e) => set("payments", { ...config.payments, mode: e.target.value as "TEST" | "LIVE" })}>
          <option value="TEST">Test (sandbox, no real money)</option><option value="LIVE">Live</option></select></label>
        {keysMissing && <p className="panel-description danger-text">The server has no Cashfree {config.payments.mode === "LIVE" ? "live" : "test"} keys, so this can&apos;t be saved with payments on.</p>}
      </div>
    </section>

    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-heading"><div><div className="panel-title">What&apos;s on offer</div><div className="panel-description">In this order. Only active items that aren&apos;t placeholders can be added; one plan can be recommended.</div></div>
        {unused.length > 0 && <select className="select-control" value="" onChange={(e) => e.target.value && set("items", [...config.items, { itemId: e.target.value, recommended: false, badge: "", highlights: [] }])} aria-label="Add an item">
          <option value="">Add…</option>{unused.map((o) => <option key={o.id} value={o.id}>{o.name} ({KIND[o.kind].toLowerCase()})</option>)}</select>}</div>
      {!config.items.length && <p className="panel-description">Nothing yet. Add plans, then modules and add-ons.</p>}
      <div className="activity-list">{config.items.map((item, index) => {
        const o = option(item.itemId);
        return <div className="activity-item storefront-item" key={item.itemId}>
          <div style={{ flex: 1 }}>
            <div className="activity-text"><strong>{o?.name ?? "No longer sellable"}</strong> <span className="muted">{o ? KIND[o.kind] : ""}{o && !o.intervals.length ? " · no current price" : ""}</span></div>
            <div className="admin-form" style={{ marginTop: 8 }}>
              {o?.kind === "PLAN" && <label className="catalogue-check"><input type="radio" name="recommended" checked={item.recommended} onChange={() => setItem(index, { recommended: true })} /> Recommended</label>}
              <label className="field"><span>Badge</span><input maxLength={24} placeholder="e.g. Most popular" value={item.badge} onChange={(e) => setItem(index, { badge: e.target.value })} /></label>
            </div>
            <label className="field"><span>Highlights (one per line, up to 8)</span><textarea rows={3} value={item.highlights.join("\n")} onChange={(e) => setItem(index, { highlights: e.target.value.split("\n").map((h) => h.slice(0, 120)).slice(0, 8) })} /></label>
          </div>
          <div className="admin-inline" style={{ flexDirection: "column" }}>
            <button className="chip-button" disabled={index === 0} onClick={() => move(index, -1)} aria-label="Move up"><ArrowUp size={13} /></button>
            <button className="chip-button" disabled={index === config.items.length - 1} onClick={() => move(index, 1)} aria-label="Move down"><ArrowDown size={13} /></button>
            <button className="chip-button danger" onClick={() => set("items", config.items.filter((_, n) => n !== index))} aria-label="Remove"><X size={13} /></button>
          </div>
        </div>;
      })}</div>
      <div className="admin-inline" style={{ marginTop: 14 }}>
        <button className="button" disabled={busy || !dirty || keysMissing} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</button>
        <button className="button secondary" disabled={busy || !dirty} onClick={() => setConfig(view.config)}>Discard changes</button>
        {view.updatedAt && <span className="muted" style={{ fontSize: 12 }}>Last saved {new Date(view.updatedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</span>}
      </div>
    </section>

    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-title">What customers see now</div>
      <p className="panel-description">From the last save{dirty ? " (save to update)" : ""}. {view.config.enabled ? "" : "Plans are hidden from customers at the moment."}</p>
      {view.hidden.length > 0 && <div className="error-box" style={{ marginBottom: 10 }}>Not shown: {view.hidden.map((h) => `${h.name ?? "an item"} (${h.reason})`).join("; ")}.</div>}
      {view.preview.length ? <div className="table-wrap"><table><thead><tr><th>Item</th><th>Monthly</th><th>Yearly</th></tr></thead><tbody>
        {view.preview.map((e) => { const m = e.quotes.find((q) => q.interval === "MONTHLY"); const y = e.quotes.find((q) => q.interval === "ANNUAL");
          const cell = (q?: Quote) => q ? <>{rupees(q.totalPaise)}<div className="muted" style={{ fontSize: 11 }}>{rupees(q.netPaise)} + {rupees(q.gstPaise)} GST</div></> : <span className="muted">—</span>;
          return <tr key={e.itemId}><td><strong>{e.name}</strong> {e.recommended && <span className="badge blue">Recommended</span>}<div className="muted" style={{ fontSize: 11 }}>{KIND[e.kind]}{e.annualSavingsPaise ? ` · yearly saves ${rupees(e.annualSavingsPaise)}` : ""}</div></td><td>{cell(m)}</td><td>{cell(y)}</td></tr>; })}
      </tbody></table></div> : <p className="panel-description">Nothing to show.</p>}
    </section>
  </>;
}
