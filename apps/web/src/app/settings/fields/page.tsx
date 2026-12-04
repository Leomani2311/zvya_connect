"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type FieldType = "TEXT" | "NUMBER" | "DATE" | "SELECT" | "BOOLEAN";
type Field = { id: string; entity: "CUSTOMER" | "LEAD"; key: string; label: string; type: FieldType; options: string[]; required: boolean; archivedAt: string | null };
type Source = { id: string; name: string; active: boolean };
const TYPE_LABEL: Record<FieldType, string> = { TEXT: "Text", NUMBER: "Number", DATE: "Date", SELECT: "Dropdown", BOOLEAN: "Yes / No" };

export default function FieldsPage() {
  const orgId = useOrganisationId();
  const [fields, setFields] = useState<Field[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [form, setForm] = useState({ entity: "CUSTOMER" as Field["entity"], label: "", type: "TEXT" as FieldType, options: "", required: false });
  const [newSource, setNewSource] = useState("");
  const [error, setError] = useState("");

  const base = `/organisations/${orgId}`;
  const load = useCallback(async () => {
    if (!orgId) return;
    const [f, s] = await Promise.all([api<Field[]>(`/organisations/${orgId}/custom-fields?includeArchived=true`), api<Source[]>(`/organisations/${orgId}/lead-sources?includeInactive=true`)]);
    setFields(f); setSources(s);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  async function run(action: () => Promise<unknown>) { setError(""); try { await action(); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } }

  function createField(e: FormEvent) {
    e.preventDefault();
    const body = { entity: form.entity, label: form.label, type: form.type, required: form.required, ...(form.type === "SELECT" ? { options: form.options.split(",").map((o) => o.trim()).filter(Boolean) } : {}) };
    void run(async () => { await api(`${base}/custom-fields`, { method: "POST", body: JSON.stringify(body) }); setForm({ ...form, label: "", options: "", required: false }); });
  }

  return <AppShell section="Fields & sources">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Fields & lead sources</h1><p className="subhead">Add the extra details your team needs on customers and leads, and the list of places enquiries come from. Never create fields for symptoms, diagnoses or treatment details.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    <div className="content-grid">
      <section className="panel">
        <div className="panel-title" style={{ marginBottom: 12 }}>Custom fields</div>
        {fields.length ? <div className="table-wrap"><table><thead><tr><th>Field</th><th>On</th><th>Type</th><th>Required</th><th></th></tr></thead><tbody>
          {fields.map((f) => <tr key={f.id} style={f.archivedAt ? { opacity: .55 } : undefined}>
            <td>{f.label}{f.type === "SELECT" && <div className="person-meta">{f.options.join(", ")}</div>}</td><td>{f.entity === "CUSTOMER" ? "Customers" : "Leads"}</td><td>{TYPE_LABEL[f.type]}</td>
            <td><input type="checkbox" aria-label={`${f.label} required`} checked={f.required} disabled={Boolean(f.archivedAt)} onChange={(e) => void run(() => api(`${base}/custom-fields/${f.id}`, { method: "PATCH", body: JSON.stringify({ required: e.target.checked }) }))} /></td>
            <td><button className="chip-button" onClick={() => void run(() => api(`${base}/custom-fields/${f.id}`, { method: "PATCH", body: JSON.stringify({ archived: !f.archivedAt }) }))}>{f.archivedAt ? "Restore" : "Hide"}</button></td>
          </tr>)}
        </tbody></table></div> : <p className="muted">No custom fields yet.</p>}
        <form className="form-grid" style={{ marginTop: 16 }} onSubmit={createField}>
          <div className="field"><label htmlFor="f-label">Field name</label><input id="f-label" required maxLength={80} placeholder="e.g. Preferred doctor, Budget" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} /></div>
          <div className="field"><label htmlFor="f-entity">Show on</label><select id="f-entity" className="select-control" value={form.entity} onChange={(e) => setForm({ ...form, entity: e.target.value as Field["entity"] })}><option value="CUSTOMER">Customers</option><option value="LEAD">Leads</option></select></div>
          <div className="field"><label htmlFor="f-type">Type</label><select id="f-type" className="select-control" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as FieldType })}>{(Object.keys(TYPE_LABEL) as FieldType[]).map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}</select></div>
          {form.type === "SELECT" && <div className="field"><label htmlFor="f-options">Options (comma separated)</label><input id="f-options" required placeholder="Dr Rao, Dr Iyer" value={form.options} onChange={(e) => setForm({ ...form, options: e.target.value })} /></div>}
          <label className="field" style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={form.required} onChange={(e) => setForm({ ...form, required: e.target.checked })} style={{ height: "auto" }} /> <span>Required</span></label>
          <div className="form-actions"><button className="button"><Plus size={14} /> Add field</button></div>
          <p className="form-hint">The type cannot be changed later. Hiding a field keeps existing values but stops showing and requiring it.</p>
        </form>
      </section>
      <section className="panel">
        <div className="panel-title" style={{ marginBottom: 12 }}>Lead sources</div>
        {sources.map((s) => <div className="task-row" key={s.id} style={{ alignItems: "center" }}><div style={{ flex: 1, opacity: s.active ? 1 : .55 }}>{s.name}</div><button className="chip-button" onClick={() => void run(() => api(`${base}/lead-sources/${s.id}`, { method: "PATCH", body: JSON.stringify({ active: !s.active }) }))}>{s.active ? "Hide" : "Show"}</button></div>)}
        <form className="form-actions" style={{ marginTop: 12, flexWrap: "wrap" }} onSubmit={(e) => { e.preventDefault(); const n = newSource; setNewSource(""); void run(() => api(`${base}/lead-sources`, { method: "POST", body: JSON.stringify({ name: n }) })); }}>
          <div className="field" style={{ margin: 0 }}><input aria-label="New source" required maxLength={80} placeholder="e.g. Health camp, Newspaper ad" value={newSource} onChange={(e) => setNewSource(e.target.value)} /></div>
          <button className="button"><Plus size={14} /> Add source</button>
        </form>
      </section>
    </div>
  </AppShell>;
}
