"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { PlatformShell, StatusBadge, day, useNotice, when } from "@/components/platform-shell";
import { PlaceholderBadge, priceText, type CataloguePrice } from "@/components/catalogue";
import { api } from "@/lib/api";

type Kind = "PLAN" | "MODULE" | "BUNDLE" | "ADDON";
type Contents = { moduleKeys: string[]; featureKeys: string[]; limits: Record<string, number | null> };
type Version = { id: string; version: number; status: "DRAFT" | "PUBLISHED" | "RETIRED"; contents: Contents; problems: string[]; publishedAt: string | null; updatedAt: string };
type Price = CataloguePrice & { effectiveFrom: string; effectiveTo: string | null; state: "current" | "scheduled" | "ended" };
type Item = {
  id: string; kind: Kind; code: string; name: string; description: string; status: string; placeholder: boolean;
  versions: Version[]; prices: Price[];
  options: {
    modules: Array<{ key: string; name: string; category: string; core: boolean; dependencies: string[]; availability: string }>;
    features: Array<{ key: string; label: string }>;
    limits: Array<{ key: string; label: string; unit: string; enforced: boolean }>;
  };
};
type Run = (a: () => Promise<unknown>, done: string) => Promise<boolean>;

const KIND_LABEL: Record<Kind, string> = { PLAN: "Plan", MODULE: "Module", BUNDLE: "Bundle", ADDON: "Add-on" };

export default function CatalogueItemPage() {
  return <PlatformShell title="Catalogue item" eyebrow="Plans & pricing" permission="plans.manage"
    actions={<Link className="button secondary" href="/platform/catalogue"><ArrowLeft size={14} /> Plans &amp; pricing</Link>}><CatalogueItem /></PlatformShell>;
}

function CatalogueItem() {
  const [id, setId] = useState("");
  const [item, setItem] = useState<Item | null>(null);
  const [loadError, setLoadError] = useState("");
  const { run, banner } = useNotice();
  useEffect(() => setId(new URLSearchParams(window.location.search).get("id") ?? ""), []);
  const load = useCallback(async () => {
    if (!id) return;
    try { setItem(await api<Item>(`/platform/catalogue/items/${encodeURIComponent(id)}`)); }
    catch (e) { setLoadError(e instanceof Error ? e.message : "Could not load this item"); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);
  /** Runs a call that returns the updated item. */
  const act = (path: string, init: RequestInit, done: string) => run(async () => setItem(await api<Item>(`/platform/catalogue/items/${id}${path}`, init)), done);

  if (loadError) return <div className="error-box" role="alert">{loadError}</div>;
  if (!item) return <div className="panel" role="status">Loading…</div>;
  return <>
    {banner}
    <Header item={item} act={act} />
    <section className="content-grid">
      <Versions item={item} act={act} />
      <Prices item={item} act={act} />
    </section>
  </>;
}

function Header({ item, act }: { item: Item; act: (path: string, init: RequestInit, done: string) => Promise<boolean> }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ name: item.name, description: item.description });
  const patch = (body: Record<string, unknown>, done: string) => act("", { method: "PATCH", body: JSON.stringify(body) }, done);
  return <section className="panel" style={{ marginBottom: 16 }}>
    <div className="panel-heading">
      <div>
        <div className="panel-title" style={{ fontSize: 18 }}>{item.name} <StatusBadge status={item.status} /> {item.placeholder && <PlaceholderBadge />}</div>
        <div className="panel-description">{KIND_LABEL[item.kind]} · <code className="key-code">{item.code}</code>{item.description ? ` · ${item.description}` : ""}</div>
      </div>
      <div className="admin-inline">
        {!editing && <button className="button secondary" onClick={() => setEditing(true)}>Edit</button>}
        {item.placeholder && <button className="button secondary" onClick={() => { if (window.confirm("Mark this as real data? Do it only after replacing the sample contents and prices. It cannot be marked as a placeholder again.")) void patch({ placeholder: false }, "Marked as real data."); }}>Mark as real</button>}
        {item.status !== "ACTIVE" && <button className="button" disabled={item.placeholder} title={item.placeholder ? "Placeholder data cannot be activated" : undefined} onClick={() => void patch({ status: "ACTIVE" }, `${item.name} is active. It can be sold once subscriptions arrive.`)}>Activate</button>}
        {item.status !== "ARCHIVED" && <button className="button secondary danger-text" onClick={() => { if (window.confirm(`Archive ${item.name}? It will no longer be offered.`)) void patch({ status: "ARCHIVED" }, `${item.name} archived.`); }}>Archive</button>}
      </div>
    </div>
    {editing && <form className="admin-inline" style={{ marginTop: 12 }} onSubmit={(e: FormEvent) => { e.preventDefault(); void patch(form, "Saved.").then((okay) => { if (okay) setEditing(false); }); }}>
      <input className="select-control" required minLength={2} maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Name" />
      <input className="select-control" style={{ flex: 1, maxWidth: "none" }} maxLength={400} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} aria-label="Description" placeholder="Description" />
      <button className="button">Save</button><button type="button" className="button secondary" onClick={() => setEditing(false)}>Cancel</button>
    </form>}
  </section>;
}

function Versions({ item, act }: { item: Item; act: (path: string, init: RequestInit, done: string) => Promise<boolean> }) {
  const draft = item.versions.find((v) => v.status === "DRAFT");
  const published = item.versions.find((v) => v.status === "PUBLISHED");
  return <div className="panel">
    <div className="panel-heading"><div className="panel-title">What it includes</div>
      {!draft && <button className="chip-button" onClick={() => void act("/versions", { method: "POST" }, "New draft created from the published version.")}>New version</button>}</div>
    {draft ? <DraftEditor key={`${draft.id}-${draft.updatedAt}`} item={item} draft={draft} act={act} /> : published ? <Summary item={item} version={published} /> : null}
    {draft && published && <details style={{ marginTop: 14 }}><summary className="muted" style={{ cursor: "pointer" }}>Published v{published.version} (what is offered now)</summary><Summary item={item} version={published} /></details>}
    <div className="muted" style={{ fontSize: 12, marginTop: 14 }}>History: {item.versions.map((v) => `v${v.version} ${v.status.toLowerCase()}${v.publishedAt ? ` ${day(v.publishedAt)}` : ""}`).join(" · ")}</div>
  </div>;
}

function Summary({ item, version }: { item: Item; version: Version }) {
  const name = (key: string) => item.options.modules.find((m) => m.key === key)?.name ?? key;
  const limit = (key: string) => item.options.limits.find((l) => l.key === key);
  const { moduleKeys, featureKeys, limits } = version.contents;
  return <div className="catalogue-summary">
    <p className="panel-description">Version {version.version}, {version.status.toLowerCase()}{version.publishedAt ? ` ${when(version.publishedAt)}` : ""}. Published versions never change.</p>
    {moduleKeys.length > 0 && <p><strong>Modules:</strong> {moduleKeys.map(name).join(", ")}</p>}
    {featureKeys.length > 0 && <p><strong>Also:</strong> {featureKeys.map((k) => item.options.features.find((f) => f.key === k)?.label ?? k).join(", ")}</p>}
    {Object.keys(limits).length > 0 && <div className="limit-summary">{Object.entries(limits).map(([key, value]) => <div key={key} className="limit-label">
      <span>{limit(key)?.label ?? key}{limit(key)?.enforced === false && <span className="muted"> (not enforced yet)</span>}</span>
      <span>{value === null ? "Unlimited" : `${item.kind === "ADDON" ? "+" : ""}${value.toLocaleString()}`}</span></div>)}</div>}
  </div>;
}

function DraftEditor({ item, draft, act }: { item: Item; draft: Version; act: (path: string, init: RequestInit, done: string) => Promise<boolean> }) {
  const [contents, setContents] = useState<Contents>(draft.contents);
  const dirty = useMemo(() => JSON.stringify(contents) !== JSON.stringify(draft.contents), [contents, draft.contents]);
  const isPlan = item.kind === "PLAN";
  const sellsModules = item.kind !== "ADDON";
  const toggleModule = (key: string) => setContents((c) => ({ ...c, moduleKeys: c.moduleKeys.includes(key) ? c.moduleKeys.filter((k) => k !== key) : [...c.moduleKeys, key] }));
  const toggleFeature = (key: string) => setContents((c) => ({ ...c, featureKeys: c.featureKeys.includes(key) ? c.featureKeys.filter((k) => k !== key) : [...c.featureKeys, key] }));
  const setLimit = (key: string, value: number | null | undefined) => setContents((c) => {
    const limits = { ...c.limits };
    if (value === undefined) delete limits[key]; else limits[key] = value;
    return { ...c, limits };
  });
  const addonKey = Object.keys(contents.limits)[0] ?? "";

  return <div>
    <p className="panel-description">Draft v{draft.version}. Save as often as you like; publishing freezes it.</p>
    {sellsModules && <fieldset className="catalogue-fieldset"><legend>Modules</legend>
      <div className="catalogue-checks">{item.options.modules.filter((m) => isPlan || !m.core).map((m) => <label key={m.key} className="catalogue-check">
        <input type="checkbox" checked={contents.moduleKeys.includes(m.key)} onChange={() => toggleModule(m.key)} />
        <span><strong>{m.name}</strong> {m.core && <span className="badge">core</span>} {m.availability === "COMING_SOON" && <span className="badge">coming soon</span>}
          {m.dependencies.length > 0 && <small className="source-note">Needs {m.dependencies.map((d) => item.options.modules.find((x) => x.key === d)?.name ?? d).join(", ")}</small>}</span>
      </label>)}</div>
    </fieldset>}
    {isPlan && item.options.features.length > 0 && <fieldset className="catalogue-fieldset"><legend>Features no module covers</legend>
      <div className="catalogue-checks">{item.options.features.map((f) => <label key={f.key} className="catalogue-check"><input type="checkbox" checked={contents.featureKeys.includes(f.key)} onChange={() => toggleFeature(f.key)} /><span>{f.label}</span></label>)}</div>
    </fieldset>}
    {isPlan && <fieldset className="catalogue-fieldset"><legend>Limits (every limit must be set)</legend>
      {item.options.limits.map((l) => {
        const value = contents.limits[l.key];
        const unlimited = value === null;
        return <div key={l.key} className="catalogue-limit">
          <span>{l.label}{!l.enforced && <small className="source-note">Not enforced yet</small>}</span>
          <input type="number" min={0} className="select-control narrow" aria-label={l.label} disabled={unlimited} value={typeof value === "number" ? value : ""} onChange={(e) => setLimit(l.key, e.target.value === "" ? undefined : Number(e.target.value))} />
          <label className="admin-inline"><input type="checkbox" checked={unlimited} onChange={(e) => setLimit(l.key, e.target.checked ? null : undefined)} /> Unlimited</label>
        </div>;
      })}
    </fieldset>}
    {item.kind === "ADDON" && <fieldset className="catalogue-fieldset"><legend>Capacity added</legend>
      <div className="admin-inline">
        <select className="select-control" aria-label="Limit" value={addonKey} onChange={(e) => setContents((c) => ({ ...c, limits: e.target.value ? { [e.target.value]: c.limits[addonKey] ?? 1 } : {} }))}>
          <option value="">Choose a limit</option>{item.options.limits.map((l) => <option key={l.key} value={l.key}>{l.label}{l.enforced ? "" : " (not enforced yet)"}</option>)}</select>
        {addonKey && <input type="number" min={1} className="select-control narrow" aria-label="Amount added" value={contents.limits[addonKey] ?? ""} onChange={(e) => setContents((c) => ({ ...c, limits: { [addonKey]: Number(e.target.value) } }))} />}
      </div>
    </fieldset>}
    {draft.problems.length > 0 && <div className="error-box" role="alert" style={{ margin: "12px 0" }}><strong>Before publishing{dirty ? " (as last saved)" : ""}:</strong><ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{draft.problems.map((p) => <li key={p}>{p}</li>)}</ul></div>}
    <div className="admin-inline" style={{ marginTop: 12 }}>
      <button className="button secondary" disabled={!dirty} onClick={() => void act(`/versions/${draft.id}`, { method: "PUT", body: JSON.stringify(contents) }, "Draft saved.")}>Save draft</button>
      <button className="button" disabled={dirty || draft.problems.length > 0} title={dirty ? "Save first" : draft.problems.length ? "Fix the problems first" : undefined}
        onClick={() => { if (window.confirm(`Publish v${draft.version}? It cannot be changed afterwards.`)) void act(`/versions/${draft.id}/publish`, { method: "POST" }, `v${draft.version} published.`); }}>Publish v{draft.version}</button>
    </div>
  </div>;
}

function Prices({ item, act }: { item: Item; act: (path: string, init: RequestInit, done: string) => Promise<boolean> }) {
  const [form, setForm] = useState({ interval: "MONTHLY" as "MONTHLY" | "ANNUAL", amount: "", taxInclusive: false, startsOn: "" });
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  async function add(event: FormEvent) {
    event.preventDefault();
    const okay = await act("/prices", { method: "POST", body: JSON.stringify({
      interval: form.interval, amountPaise: Math.round(Number(form.amount) * 100), taxInclusive: form.taxInclusive,
      ...(form.startsOn ? { effectiveFrom: new Date(`${form.startsOn}T00:00:00`).toISOString() } : {}),
    }) }, form.startsOn ? "Price scheduled." : "Price added. The previous price for this interval has ended.");
    if (okay) setForm({ ...form, amount: "", startsOn: "" });
  }
  return <div className="panel">
    <div className="panel-title">Prices</div>
    <p className="panel-description">In rupees. A price is never edited: add a new one and the current one ends when it starts. A scheduled price can be removed before it starts.</p>
    {item.prices.length ? <div className="table-wrap"><table><thead><tr><th>Price</th><th>From</th><th>Until</th><th /></tr></thead><tbody>
      {item.prices.map((p) => <tr key={p.id} className={p.state === "ended" ? "muted" : ""}>
        <td>{priceText(p)} {p.state !== "ended" && <StatusBadge status={p.state === "current" ? "active" : "pending"} />}</td>
        <td>{when(p.effectiveFrom)}</td><td>{p.effectiveTo ? when(p.effectiveTo) : "—"}</td>
        <td>{p.state === "scheduled" && <button className="chip-button danger" onClick={() => void act(`/prices/${p.id}`, { method: "DELETE" }, "Scheduled price removed.")}>Remove</button>}</td>
      </tr>)}
    </tbody></table></div> : <p className="panel-description">No prices yet.</p>}
    <form onSubmit={add} style={{ marginTop: 14 }}>
      <div className="admin-form">
        <label className="field"><span>Billed</span><select value={form.interval} onChange={(e) => setForm({ ...form, interval: e.target.value as "MONTHLY" | "ANNUAL" })}><option value="MONTHLY">Monthly</option><option value="ANNUAL">Yearly</option></select></label>
        <label className="field"><span>Amount (₹)</span><input type="number" required min={0} max={10_000_000} step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
        <label className="field"><span>Starts (empty: now)</span><input type="date" min={tomorrow} value={form.startsOn} onChange={(e) => setForm({ ...form, startsOn: e.target.value })} /></label>
      </div>
      <label className="admin-inline" style={{ marginBottom: 10 }}><input type="checkbox" checked={form.taxInclusive} onChange={(e) => setForm({ ...form, taxInclusive: e.target.checked })} /> Amount includes GST</label>
      <button className="button" disabled={form.amount === ""}>Add price</button>
    </form>
  </div>;
}
