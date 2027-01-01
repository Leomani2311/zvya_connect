"use client";

import { FormEvent, KeyboardEvent, useCallback, useEffect, useState } from "react";
import { Calendar, ChevronDown, EyeOff, Hash, List, Plus, RotateCcw, ToggleLeft, Type, X } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SidePanel } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type FieldType = "TEXT" | "NUMBER" | "DATE" | "SELECT" | "BOOLEAN";
type Entity = "CUSTOMER" | "LEAD";
type Field = { id: string; entity: Entity; key: string; label: string; type: FieldType; options: string[]; required: boolean; archivedAt: string | null };
type Source = { id: string; name: string; active: boolean; leadCount: number; recentCount: number };

const TYPES: Array<{ type: FieldType; label: string; hint: string; icon: typeof Type }> = [
  { type: "TEXT", label: "Text", hint: "A name, reference or short note", icon: Type },
  { type: "NUMBER", label: "Number", hint: "A budget, quantity or count", icon: Hash },
  { type: "DATE", label: "Date", hint: "A birthday, renewal or move-in date", icon: Calendar },
  { type: "SELECT", label: "Dropdown", hint: "One choice from a list you set", icon: List },
  { type: "BOOLEAN", label: "Yes / No", hint: "A simple tick", icon: ToggleLeft },
];
const typeOf = (t: FieldType) => TYPES.find((x) => x.type === t)!;
const ENTITY_LABEL: Record<Entity, string> = { CUSTOMER: "Customers", LEAD: "Leads" };

export default function FieldsPage() {
  const orgId = useOrganisationId();
  const base = `/organisations/${orgId}`;
  const [tab, setTab] = useState<"fields" | "sources">("fields");
  const [entity, setEntity] = useState<Entity>("CUSTOMER");
  const [fields, setFields] = useState<Field[] | null>(null);
  const [sources, setSources] = useState<Source[] | null>(null);
  const [editing, setEditing] = useState<Field | "new" | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    const [f, s] = await Promise.all([api<Field[]>(`/organisations/${orgId}/custom-fields?includeArchived=true`), api<Source[]>(`/organisations/${orgId}/lead-sources?includeInactive=true&counts=true`)]);
    setFields(f); setSources(s);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  async function run(action: () => Promise<unknown>) { setError(""); try { await action(); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } }

  useEffect(() => { if (new URLSearchParams(window.location.search).get("tab") === "sources") setTab("sources"); }, []);
  const mine = fields?.filter((f) => f.entity === entity) ?? [];
  const live = mine.filter((f) => !f.archivedAt), hidden = mine.filter((f) => f.archivedAt);
  const count = (e: Entity) => fields?.filter((f) => f.entity === e && !f.archivedAt).length ?? 0;

  return <AppShell section="Fields & sources">
    <div className="page-head">
      <div><h1>Fields & lead sources</h1><p>The extra details your team records on customers and leads, and the list of places enquiries come from. Only owners and admins can change these.</p></div>
      {tab === "fields" ? <button className="button" onClick={() => setEditing("new")}><Plus size={15} /> New field</button> : null}
    </div>
    <div className="tab-bar" role="tablist" aria-label="Fields and sources">
      <button role="tab" aria-selected={tab === "fields"} className={`tab ${tab === "fields" ? "active" : ""}`} onClick={() => setTab("fields")}>Custom fields <span className="tab-count">{fields ? fields.filter((f) => !f.archivedAt).length : ""}</span></button>
      <button role="tab" aria-selected={tab === "sources"} className={`tab ${tab === "sources" ? "active" : ""}`} onClick={() => setTab("sources")}>Lead sources <span className="tab-count">{sources ? sources.filter((s) => s.active).length : ""}</span></button>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    {tab === "fields" ? <section className="panel flush">
      <div className="panel-heading padded">
        <div className="segmented" role="group" aria-label="Show fields for">{(["CUSTOMER", "LEAD"] as const).map((e) => <button key={e} type="button" aria-pressed={entity === e} onClick={() => setEntity(e)}>{ENTITY_LABEL[e]} <span className="tab-count">{count(e)}</span></button>)}</div>
        <span className="plain-meta">{entity === "CUSTOMER" ? "Shown on every customer's profile" : "Shown on every lead"}</span>
      </div>
      {!fields ? <div className="skeleton-row" style={{ padding: 20 }}><span className="skeleton" style={{ width: "40%", height: 14 }} /></div>
        : live.length === 0 ? <div className="empty"><div className="empty-icon"><List size={17} /></div><strong>No {ENTITY_LABEL[entity].toLowerCase()} fields yet</strong><p>Add the details your team asks for every time, like a budget, a preferred branch or a renewal date.</p><button className="button secondary" onClick={() => setEditing("new")}><Plus size={14} /> New field</button></div>
        : <ul className="field-list">{live.map((f) => <FieldRow key={f.id} f={f} onOpen={() => setEditing(f)} onRequired={(v) => void run(() => api(`${base}/custom-fields/${f.id}`, { method: "PATCH", body: JSON.stringify({ required: v }) }))} onHide={() => void run(() => api(`${base}/custom-fields/${f.id}`, { method: "PATCH", body: JSON.stringify({ archived: true }) }))} />)}</ul>}
      {hidden.length > 0 && <div className="hidden-group">
        <button type="button" className="hidden-toggle" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}><ChevronDown size={14} style={{ transform: showHidden ? "none" : "rotate(-90deg)" }} /> Hidden fields <span className="tab-count">{hidden.length}</span></button>
        {showHidden && <ul className="field-list muted-list">{hidden.map((f) => { const T = typeOf(f.type); return <li key={f.id} className="field-item"><span className="field-icon"><T.icon size={15} /></span><span className="plain-main"><span className="plain-title">{f.label}</span><span className="plain-meta">{T.label} · values kept</span></span><span /><button className="button secondary compact" onClick={() => void run(() => api(`${base}/custom-fields/${f.id}`, { method: "PATCH", body: JSON.stringify({ archived: false }) }))}><RotateCcw size={13} /> Restore</button></li>; })}</ul>}
      </div>}
    </section> : null}
    {tab === "fields" && <p className="form-hint" style={{ marginTop: 16 }}>Only record what your team needs. Avoid sensitive personal details, such as health, financial or identity numbers, unless your business must keep them and customers know why.</p>}
    {tab === "sources" && <Sources base={base} sources={sources} run={run} />}

    {editing && <FieldPanel base={base} field={editing === "new" ? null : editing} entity={entity} onClose={() => setEditing(null)} onSaved={async (e) => { setEditing(null); setEntity(e); await load(); }} />}
  </AppShell>;
}

function FieldRow({ f, onOpen, onRequired, onHide }: { f: Field; onOpen: () => void; onRequired: (v: boolean) => void; onHide: () => void }) {
  const T = typeOf(f.type);
  return <li className="field-item">
    <span className="field-icon"><T.icon size={15} /></span>
    <button type="button" className="plain-main field-open" onClick={onOpen}>
      <span className="plain-title">{f.label}</span>
      <span className="plain-meta">{T.label}{f.type === "SELECT" && f.options.length ? ` · ${f.options.slice(0, 4).join(", ")}${f.options.length > 4 ? ` +${f.options.length - 4}` : ""}` : ""}</span>
    </button>
    <label className="required-toggle"><span>Required</span><span className="switch"><input type="checkbox" checked={f.required} onChange={(e) => onRequired(e.target.checked)} /><span aria-hidden="true" /><span className="sr-only">{f.label} required</span></span></label>
    <button className="icon-button small" aria-label={`Hide ${f.label}`} title="Hide (values are kept)" onClick={onHide}><EyeOff size={14} /></button>
  </li>;
}

function FieldPanel({ base, field, entity: initialEntity, onClose, onSaved }: { base: string; field: Field | null; entity: Entity; onClose: () => void; onSaved: (e: Entity) => Promise<void> }) {
  const [entity, setEntity] = useState<Entity>(field?.entity ?? initialEntity);
  const [label, setLabel] = useState(field?.label ?? "");
  const [type, setType] = useState<FieldType>(field?.type ?? "TEXT");
  const [options, setOptions] = useState<string[]>(field?.options ?? []);
  const [option, setOption] = useState("");
  const [required, setRequired] = useState(field?.required ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function addOption() { const v = option.trim(); if (v && !options.includes(v) && options.length < 50) setOptions([...options, v]); setOption(""); }
  function onOptionKey(e: KeyboardEvent<HTMLInputElement>) { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addOption(); } else if (e.key === "Backspace" && !option && options.length) setOptions(options.slice(0, -1)); }
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    const opts = type === "SELECT" ? [...options, ...(option.trim() && !options.includes(option.trim()) ? [option.trim()] : [])] : undefined;
    try {
      if (field) await api(`${base}/custom-fields/${field.id}`, { method: "PATCH", body: JSON.stringify({ label, required, ...(opts ? { options: opts } : {}) }) });
      else await api(`${base}/custom-fields`, { method: "POST", body: JSON.stringify({ entity, label, type, required, ...(opts ? { options: opts } : {}) }) });
      await onSaved(entity);
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to save the field"); setBusy(false); }
  }
  return <SidePanel title={field ? "Edit field" : "New field"} onClose={onClose}>
    <form className="side-panel-body" onSubmit={(e) => void save(e)}>
      <div className="field"><span>Show on</span>
        <div className="segmented" role="group" aria-label="Show on">{(["CUSTOMER", "LEAD"] as const).map((x) => <button key={x} type="button" aria-pressed={entity === x} disabled={!!field} onClick={() => setEntity(x)}>{ENTITY_LABEL[x]}</button>)}</div></div>
      <div className="field"><label htmlFor="f-label">Name</label><input id="f-label" required maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Budget, Preferred branch" autoFocus={!field} /></div>
      <div className="field"><span>Type</span>
        <div className="type-pick" role="radiogroup" aria-label="Type">{TYPES.map((t) => <button type="button" key={t.type} role="radio" aria-checked={type === t.type} disabled={!!field && field.type !== t.type} className="type-option" onClick={() => setType(t.type)}>
          <t.icon size={16} /><span><strong>{t.label}</strong><small>{t.hint}</small></span></button>)}</div>
        {field && <span className="form-hint">The type can&apos;t change once values are saved.</span>}
      </div>
      {type === "SELECT" && <div className="field"><label htmlFor="f-opt">Choices</label>
        <div className="option-input" onClick={() => document.getElementById("f-opt")?.focus()}>
          {options.map((o) => <span key={o} className="option-chip">{o}<button type="button" aria-label={`Remove ${o}`} onClick={() => setOptions(options.filter((x) => x !== o))}><X size={12} /></button></span>)}
          <input id="f-opt" maxLength={80} value={option} onChange={(e) => setOption(e.target.value)} onKeyDown={onOptionKey} onBlur={addOption} placeholder={options.length ? "Add another" : "Type a choice and press Enter"} />
        </div>
        <span className="form-hint">At least two. Removing a choice keeps it on records that already have it.</span></div>}
      <label className="switch-row"><input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} /><span><strong>Required</strong><small>The team must fill it in before saving a {entity === "CUSTOMER" ? "customer" : "lead"}</small></span></label>

      <div className="field"><span>Preview</span><div className="field-preview">
        <label htmlFor="f-preview">{label || "Field name"}{required && <span className="req"> *</span>}</label>
        {type === "TEXT" ? <input id="f-preview" disabled placeholder="Text" />
          : type === "NUMBER" ? <input id="f-preview" disabled placeholder="0" inputMode="numeric" />
          : type === "DATE" ? <input id="f-preview" disabled type="date" />
          : type === "SELECT" ? <select id="f-preview" className="select-control" disabled><option>{options[0] ?? "Choose"}</option></select>
          : <label className="switch-row"><input id="f-preview" type="checkbox" disabled /><span>Yes</span></label>}
      </div></div>

      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="form-actions"><button className="button" disabled={busy || !label.trim() || (type === "SELECT" && options.length + (option.trim() ? 1 : 0) < 2)}>{busy ? "Saving…" : field ? "Save" : "Add field"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </SidePanel>;
}

function Sources({ base, sources, run }: { base: string; sources: Source[] | null; run: (a: () => Promise<unknown>) => Promise<void> }) {
  const [names, setNames] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  if (!sources) return <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div>;
  const max = Math.max(1, ...sources.map((s) => s.recentCount));
  const ordered = [...sources].sort((a, b) => Number(b.active) - Number(a.active));
  return <section className="panel flush">
    <div className="source-head"><span>Source</span><span>Leads, last 90 days</span><span>All time</span><span>Offered</span></div>
    <ul className="source-list">{ordered.map((s) => <li key={s.id} className={`source-item ${s.active ? "" : "off"}`}>
      <input aria-label="Source name" className="inline-input" maxLength={80} value={names[s.id] ?? s.name} onChange={(e) => setNames({ ...names, [s.id]: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        onBlur={() => { const n = names[s.id]?.trim(); if (n && n !== s.name) void run(() => api(`${base}/lead-sources/${s.id}`, { method: "PATCH", body: JSON.stringify({ name: n }) })); else setNames(({ [s.id]: _, ...rest }) => rest); }} />
      <span className="source-bar-cell"><span className="source-bar"><span style={{ width: `${(s.recentCount / max) * 100}%` }} /></span><span className="source-num">{s.recentCount.toLocaleString("en-IN")}</span></span>
      <span className="source-num">{s.leadCount.toLocaleString("en-IN")}</span>
      <span className="switch"><input type="checkbox" checked={s.active} aria-label={`Offer ${s.name} when adding a lead`} onChange={(e) => void run(() => api(`${base}/lead-sources/${s.id}`, { method: "PATCH", body: JSON.stringify({ active: e.target.checked }) }))} /><span aria-hidden="true" /></span>
    </li>)}</ul>
    <form className="stage-add source-add" onSubmit={(e) => { e.preventDefault(); const n = name.trim(); setName(""); if (n) void run(() => api(`${base}/lead-sources`, { method: "POST", body: JSON.stringify({ name: n }) })); }}>
      <Plus size={15} className="muted" aria-hidden="true" />
      <input aria-label="New source" required maxLength={80} placeholder="Add a source, e.g. Trade fair, Newspaper ad" value={name} onChange={(e) => setName(e.target.value)} />
      <button className="button compact" disabled={!name.trim()}>Add</button>
    </form>
    <p className="form-hint" style={{ margin: 0, padding: "0 20px 16px" }}>Turned-off sources aren&apos;t offered when adding a lead; leads that already have them keep them. Renaming a source also updates its past leads, customers, ad spend, ad connections and automation rules.</p>
  </section>;
}
