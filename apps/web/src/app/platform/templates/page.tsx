"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Check, Eye, FilePlus2, Plus, Rocket, Save, Trash2 } from "lucide-react";
import { api } from "@/lib/api";

// ---------- Types (GET /platform/catalog) ----------

type VersionRow = { id: string; version: number; status: "DRAFT" | "PUBLISHED" | "RETIRED"; notes: string | null; publishedAt: string | null; createdAt: string; organisations: number };
type Template = { id: string; key: string; name: string; description: string | null; isDefault: boolean; active: boolean; industry: { key: string; name: string } | null; categories: number; organisations: number; versions: VersionRow[] };
type Category = { id: string; key: string; name: string; description: string | null; icon: string | null; position: number; active: boolean; template: { key: string; name: string } | null };
type Industry = { id: string; key: string; name: string; description: string | null; icon: string | null; position: number; active: boolean; categories: Category[] };
type Size = { size: string; label: string; minEmployees: number; maxEmployees: number | null; description: string | null; recommendations: { automationLevel?: string; aiAgentCapacity?: number; dashboard?: string; integrations?: string[] } };
type Module = { key: string; name: string; description: string; core: boolean; dependencies: string[]; availability: "AVAILABLE" | "COMING_SOON" | "RETIRED"; featureKeys: string[]; position: number; organisationsEnabled: number };
type Catalog = { industries: Industry[]; sizes: Size[]; modules: Module[]; templates: Template[] };
type VersionDetail = { id: string; version: number; status: VersionRow["status"]; notes: string | null; definition: unknown; problems: string[]; template: { key: string; name: string } };
type Preview = {
  size: string; sizeLabel: string; automationLevel: string; aiAgentCapacity: number;
  modules: Array<{ key: string; name: string; tier: string; available: boolean }>;
  workflows: Array<{ key: string; name: string; available: boolean }>; aiAgents: Array<{ key: string; name: string }>;
  roles: Array<{ key: string; name: string }>; settings: { pipelineStages: Array<{ key: string; name: string }>; leadSources: string[]; currency: string; timezone: string };
};

const TABS = [["templates", "Templates"], ["directory", "Business types"], ["sizes", "Sizes"], ["modules", "Modules"]] as const;
type Tab = typeof TABS[number][0];
const statusTone = { DRAFT: "amber", PUBLISHED: "green", RETIRED: "" } as const;
const KEY = /^[a-z][a-z0-9_]{1,59}$/;

export default function PlatformTemplatesPage() {
  const router = useRouter();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [tab, setTab] = useState<Tab>("templates");
  const [editing, setEditing] = useState<{ key: string; version: number } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(() => api<Catalog>("/platform/catalog").then(setCatalog).catch((e) => {
    const message = e instanceof Error ? e.message : "";
    if (/unauthori|sign in|session/i.test(message)) router.replace("/platform-login");
    else setError(message || "Could not load templates");
  }), [router]);
  useEffect(() => { void load(); }, [load]);

  /** Runs a change, shows its outcome, and reloads the catalogue. */
  const act = useCallback(async (run: () => Promise<unknown>, done: string) => {
    setError(""); setNotice("");
    try { await run(); setNotice(done); await load(); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "That change could not be made"); return false; }
  }, [load]);

  return <main className="admin-page">
    <header className="page-head" style={{ alignItems: "center" }}>
      <div><div className="eyebrow"><Link className="text-link" href="/platform">Platform</Link> · Onboarding</div><h1>Business templates</h1>
        <p className="subhead">What new organisations are offered when they set up. Publishing a version affects new organisations only. Existing ones keep the configuration they started with.</p></div>
    </header>
    <nav className="admin-tabs" role="tablist" aria-label="Template administration">{TABS.map(([key, label]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => { setTab(key); setEditing(null); }}>{label}</button>)}</nav>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {!catalog ? <div className="panel" role="status">Loading templates…</div>
      : editing ? <VersionEditor target={editing} catalog={catalog} act={act} onClose={() => { setEditing(null); void load(); }} />
      : tab === "templates" ? <TemplatesTab catalog={catalog} act={act} onEdit={setEditing} />
      : tab === "directory" ? <DirectoryTab catalog={catalog} act={act} />
      : tab === "sizes" ? <SizesTab catalog={catalog} act={act} />
      : <ModulesTab catalog={catalog} act={act} />}
  </main>;
}

type Act = (run: () => Promise<unknown>, done: string) => Promise<boolean>;
const send = (path: string, method: string, body?: unknown) => api(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

// ---------- Templates and versions ----------

function TemplatesTab({ catalog, act, onEdit }: { catalog: Catalog; act: Act; onEdit: (t: { key: string; version: number }) => void }) {
  const [form, setForm] = useState({ key: "", name: "", basedOn: "general_business", industryKey: "" });
  const [open, setOpen] = useState(false);
  const published = catalog.templates.filter((t) => t.versions.some((v) => v.status === "PUBLISHED"));

  async function create() {
    const okay = await act(() => send("/platform/templates", "POST", { key: form.key, name: form.name, basedOn: form.basedOn, ...(form.industryKey ? { industryKey: form.industryKey } : {}) }), `${form.name} created with a first draft.`);
    if (okay) { setOpen(false); onEdit({ key: form.key, version: 1 }); }
  }

  return <>
    <div className="admin-toolbar"><button className="button" onClick={() => setOpen(!open)}><Plus size={15} /> New template</button></div>
    {open && <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title">New template</div>
      <div className="admin-form">
        <label className="field"><span>Name</span><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Dental clinic" /></label>
        <label className="field"><span>Key</span><input value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") })} placeholder="dental_clinic" aria-invalid={Boolean(form.key) && !KEY.test(form.key)} /><small className="muted">Lowercase, permanent.</small></label>
        <label className="field"><span>Start from</span><select value={form.basedOn} onChange={(e) => setForm({ ...form, basedOn: e.target.value })}>{published.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}</select></label>
        <label className="field"><span>Industry</span><select value={form.industryKey} onChange={(e) => setForm({ ...form, industryKey: e.target.value })}><option value="">Any</option>{catalog.industries.map((i) => <option key={i.key} value={i.key}>{i.name}</option>)}</select></label>
      </div>
      <button className="button" disabled={!KEY.test(form.key) || form.name.trim().length < 2} onClick={() => void create()}>Create draft</button>
    </section>}
    {catalog.templates.map((t) => {
      const draft = t.versions.find((v) => v.status === "DRAFT");
      return <section key={t.key} className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-heading">
          <div><div className="panel-title">{t.name} {t.isDefault && <span className="badge blue">Default</span>} {!t.active && <span className="badge">Off</span>}</div>
            <div className="panel-description">{t.key} · {t.industry?.name ?? "Any industry"} · {t.categories} business type{t.categories === 1 ? "" : "s"} · {t.organisations} organisation{t.organisations === 1 ? "" : "s"}</div></div>
          <div className="mod-actions">
            {!t.isDefault && t.active && t.versions.some((v) => v.status === "PUBLISHED") && <button className="button secondary" onClick={() => void act(() => send(`/platform/templates/${t.key}`, "PATCH", { isDefault: true }), `${t.name} is now the default template.`)}>Make default</button>}
            {!t.isDefault && <button className="button secondary" onClick={() => void act(() => send(`/platform/templates/${t.key}`, "PATCH", { active: !t.active }), t.active ? `${t.name} switched off. Its business types use the default template.` : `${t.name} switched on.`)}>{t.active ? "Switch off" : "Switch on"}</button>}
            {!draft && <button className="button secondary" onClick={() => void act(async () => { const v = await send(`/platform/templates/${t.key}/versions`, "POST", {}) as { version: number }; onEdit({ key: t.key, version: v.version }); }, "New draft created.")}><FilePlus2 size={14} /> New draft</button>}
          </div>
        </div>
        <div className="table-wrap"><table><thead><tr><th>Version</th><th>Status</th><th>Organisations</th><th>Notes</th><th>Published</th><th /></tr></thead><tbody>
          {t.versions.map((v) => <tr key={v.id}>
            <td>v{v.version}</td><td><span className={`badge ${statusTone[v.status]}`}>{v.status.toLowerCase()}</span></td><td>{v.organisations}</td>
            <td className="muted">{v.notes ?? "—"}</td><td>{v.publishedAt ? new Date(v.publishedAt).toLocaleDateString() : "—"}</td>
            <td style={{ textAlign: "right" }}><button className="chip-button" onClick={() => onEdit({ key: t.key, version: v.version })}>{v.status === "DRAFT" ? "Edit" : "View"}</button></td>
          </tr>)}
        </tbody></table></div>
      </section>;
    })}
  </>;
}

function VersionEditor({ target, catalog, act, onClose }: { target: { key: string; version: number }; catalog: Catalog; act: Act; onClose: () => void }) {
  const [detail, setDetail] = useState<VersionDetail | null>(null);
  const [text, setText] = useState("");
  const [notes, setNotes] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [parseError, setParseError] = useState("");
  const [employees, setEmployees] = useState(8);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const base = `/platform/templates/${target.key}/versions/${target.version}`;
  const editable = detail?.status === "DRAFT";

  const read = useCallback(() => api<VersionDetail>(base).then((d) => { setDetail(d); setText(JSON.stringify(d.definition, null, 2)); setNotes(d.notes ?? ""); setProblems(d.problems); }), [base]);
  useEffect(() => { void read(); }, [read]);

  const runPreview = useCallback(() => {
    setPreviewError("");
    api<Preview>(`${base}/preview`, { method: "POST", body: JSON.stringify({ employeeCount: employees, locationCount: 1 }) }).then(setPreview).catch((e) => { setPreview(null); setPreviewError(e instanceof Error ? e.message : "Preview failed"); });
  }, [base, employees]);
  useEffect(() => { if (detail) runPreview(); }, [detail, runPreview]);

  const parsed = useMemo(() => { try { return { value: JSON.parse(text) as unknown, error: "" }; } catch (e) { return { value: null, error: e instanceof Error ? e.message : "Invalid JSON" }; } }, [text]);
  useEffect(() => setParseError(parsed.error), [parsed.error]);

  async function save() {
    if (parsed.error) return;
    await act(async () => {
      const r = await send(base, "PUT", { definition: parsed.value, notes: notes || null }) as { problems: string[] };
      setProblems(r.problems); await read();
    }, "Draft saved.");
  }

  if (!detail) return <div className="panel" role="status">Loading version…</div>;
  const name = (key: string) => catalog.modules.find((m) => m.key === key)?.name ?? key;

  return <>
    <div className="admin-toolbar">
      <button className="button secondary" onClick={onClose}><ArrowLeft size={14} /> All templates</button>
      <div className="mod-actions">
        {editable && <button className="button secondary" onClick={() => { if (window.confirm(`Delete draft v${detail.version}?`)) void act(() => send(base, "DELETE"), "Draft deleted.").then((o) => o && onClose()); }}><Trash2 size={14} /> Delete draft</button>}
        {editable && <button className="button secondary" disabled={Boolean(parseError)} onClick={() => void save()}><Save size={14} /> Save draft</button>}
        {editable && <button className="button" disabled={problems.length > 0} title={problems.length ? "Fix the problems first" : undefined}
          onClick={() => { if (window.confirm(`Publish v${detail.version} of ${detail.template.name}? New organisations will use it; existing ones are not changed.`)) void act(() => send(`${base}/publish`, "POST"), `v${detail.version} published.`).then((o) => o && onClose()); }}><Rocket size={14} /> Publish</button>}
      </div>
    </div>
    <div className="admin-split">
      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">{detail.template.name} · v{detail.version} <span className={`badge ${statusTone[detail.status]}`}>{detail.status.toLowerCase()}</span></div>
          <div className="panel-description">{editable ? "Edit the definition below. It's checked when you save, and again when you publish." : "Published and retired versions can't be changed. Create a new draft to make changes."}</div></div></div>
        {editable && <label className="field"><span>Notes</span><input value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} placeholder="What changed in this version" /></label>}
        {problems.length > 0 ? <div className="error-box" role="alert" style={{ marginBottom: 12 }}><strong>Fix before publishing</strong><ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul></div>
          : <div className="form-message success"><Check size={13} style={{ verticalAlign: "-2px" }} /> No problems found</div>}
        {parseError && <div className="error-box" style={{ marginBottom: 12 }}>JSON: {parseError}</div>}
        <textarea className="admin-json" spellCheck={false} readOnly={!editable} value={text} onChange={(e) => setText(e.target.value)} aria-label="Template definition (JSON)" />
      </section>
      <section className="panel admin-preview">
        <div className="panel-heading"><div><div className="panel-title"><Eye size={15} style={{ verticalAlign: "-2px" }} /> Preview</div><div className="panel-description">What onboarding would recommend from the saved version</div></div></div>
        <label className="field"><span>Team size</span><input type="number" min={1} value={employees} onChange={(e) => setEmployees(Math.max(1, Number(e.target.value) || 1))} onBlur={runPreview} /></label>
        {previewError && <div className="error-box">{previewError}</div>}
        {preview && <dl className="admin-dl">
          <dt>Size</dt><dd>{preview.sizeLabel} · {preview.automationLevel} automation · up to {preview.aiAgentCapacity} AI agent{preview.aiAgentCapacity === 1 ? "" : "s"}</dd>
          {(["required", "recommended", "optional"] as const).map((tier) => <div key={tier} style={{ display: "contents" }}><dt>{tier}</dt><dd className="onb-chips">{preview.modules.filter((m) => m.tier === tier).map((m) => <span key={m.key} className={`badge ${m.available ? "blue" : "amber"}`}>{name(m.key)}</span>)}</dd></div>)}
          <dt>Pipeline</dt><dd>{preview.settings.pipelineStages.map((s) => s.name).join(" → ")}</dd>
          <dt>Workflows</dt><dd>{preview.workflows.map((w) => w.name).join(", ") || "None"}</dd>
          <dt>AI agents</dt><dd>{preview.aiAgents.map((a) => a.name).join(", ") || "None"}</dd>
          <dt>Roles</dt><dd>{preview.roles.map((r) => r.name).join(", ") || "Built-in roles only"}</dd>
          <dt>Lead sources</dt><dd>{preview.settings.leadSources.join(", ")}</dd>
          <dt>Locale</dt><dd>{preview.settings.currency} · {preview.settings.timezone}</dd>
        </dl>}
      </section>
    </div>
  </>;
}

// ---------- Directory ----------

function DirectoryTab({ catalog, act }: { catalog: Catalog; act: Act }) {
  const usable = catalog.templates.filter((t) => t.active && t.versions.some((v) => v.status === "PUBLISHED") && !t.isDefault);
  const defaultName = catalog.templates.find((t) => t.isDefault)?.name ?? "Default";
  const [newIndustry, setNewIndustry] = useState({ key: "", name: "" });
  const [newCategory, setNewCategory] = useState<Record<string, { key: string; name: string }>>({});

  const saveCategory = (industry: Industry, c: Category, change: Partial<{ name: string; active: boolean; templateKey: string | null }>) =>
    act(() => send(`/platform/catalog/categories/${c.key}`, "PUT", { industryKey: industry.key, name: change.name ?? c.name, active: change.active ?? c.active, templateKey: change.templateKey === undefined ? (c.template?.key ?? null) : change.templateKey }), `${change.name ?? c.name} saved.`);

  return <>
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title">Add an industry</div>
      <div className="admin-form">
        <label className="field"><span>Name</span><input value={newIndustry.name} onChange={(e) => setNewIndustry({ ...newIndustry, name: e.target.value })} /></label>
        <label className="field"><span>Key</span><input value={newIndustry.key} onChange={(e) => setNewIndustry({ ...newIndustry, key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") })} /></label>
      </div>
      <button className="button secondary" disabled={!KEY.test(newIndustry.key) || newIndustry.name.trim().length < 2} onClick={() => void act(() => send(`/platform/catalog/industries/${newIndustry.key}`, "PUT", { name: newIndustry.name }), `${newIndustry.name} added.`).then((o) => o && setNewIndustry({ key: "", name: "" }))}><Plus size={14} /> Add industry</button>
    </section>
    {catalog.industries.map((i) => {
      const draft = newCategory[i.key] ?? { key: "", name: "" };
      return <section key={i.key} className="panel" style={{ marginBottom: 16 }}>
        <div className="panel-heading">
          <div><div className="panel-title">{i.name} {!i.active && <span className="badge">Hidden</span>}</div><div className="panel-description">{i.key} · {i.categories.length} business types</div></div>
          <button className="button secondary" onClick={() => void act(() => send(`/platform/catalog/industries/${i.key}`, "PUT", { name: i.name, active: !i.active }), i.active ? `${i.name} hidden from onboarding.` : `${i.name} shown in onboarding.`)}>{i.active ? "Hide" : "Show"}</button>
        </div>
        <div className="table-wrap"><table><thead><tr><th>Business type</th><th>Template</th><th>Shown</th></tr></thead><tbody>
          {i.categories.map((c) => <tr key={c.key}>
            <td><input className="select-control" defaultValue={c.name} aria-label={`Name of ${c.name}`} onBlur={(e) => { if (e.target.value.trim() && e.target.value !== c.name) void saveCategory(i, c, { name: e.target.value.trim() }); }} /><div className="muted" style={{ fontSize: 11 }}>{c.key}</div></td>
            <td><select className="select-control" value={c.template?.key ?? ""} aria-label={`Template for ${c.name}`} onChange={(e) => void saveCategory(i, c, { templateKey: e.target.value || null })}>
              <option value="">{defaultName} (default)</option>{usable.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}</select></td>
            <td><input type="checkbox" className="onb-switch" checked={c.active} onChange={() => void saveCategory(i, c, { active: !c.active })} aria-label={`Show ${c.name}`} /></td>
          </tr>)}
          <tr><td colSpan={3}><div className="admin-inline">
            <input className="select-control" placeholder="New business type" value={draft.name} onChange={(e) => setNewCategory({ ...newCategory, [i.key]: { name: e.target.value, key: draft.key || "" } })} />
            <input className="select-control" placeholder={`${i.key}_…`} value={draft.key} onChange={(e) => setNewCategory({ ...newCategory, [i.key]: { ...draft, key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") } })} aria-label="Key" />
            <button className="chip-button" disabled={!KEY.test(draft.key) || draft.name.trim().length < 2} onClick={() => void act(() => send(`/platform/catalog/categories/${draft.key}`, "PUT", { industryKey: i.key, name: draft.name, templateKey: null }), `${draft.name} added.`).then((o) => o && setNewCategory({ ...newCategory, [i.key]: { key: "", name: "" } }))}><Plus size={12} /> Add</button>
          </div></td></tr>
        </tbody></table></div>
      </section>;
    })}
  </>;
}

// ---------- Sizes ----------

function SizesTab({ catalog, act }: { catalog: Catalog; act: Act }) {
  const [rows, setRows] = useState(catalog.sizes);
  useEffect(() => setRows(catalog.sizes), [catalog.sizes]);
  const edit = (i: number, change: Partial<Size> & { rec?: Partial<Size["recommendations"]> }) => setRows((r) => r.map((x, j) => j !== i ? x : { ...x, ...change, recommendations: { ...x.recommendations, ...change.rec } }));
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Business sizes</div><div className="panel-description">Ranges must start at 1 and follow on without gaps. The largest size has no upper limit. These never set prices.</div></div></div>
    <div className="table-wrap"><table><thead><tr><th>Size</th><th>Label</th><th>From</th><th>To</th><th>Automation</th><th>AI agents</th><th /></tr></thead><tbody>
      {rows.map((s, i) => <tr key={s.size}>
        <td>{s.size}</td>
        <td><input className="select-control" value={s.label} onChange={(e) => edit(i, { label: e.target.value })} aria-label={`${s.size} label`} /></td>
        <td><input className="select-control narrow" type="number" min={1} value={s.minEmployees} onChange={(e) => edit(i, { minEmployees: Number(e.target.value) })} aria-label={`${s.size} from`} /></td>
        <td><input className="select-control narrow" type="number" min={1} value={s.maxEmployees ?? ""} placeholder="No limit" onChange={(e) => edit(i, { maxEmployees: e.target.value ? Number(e.target.value) : null })} aria-label={`${s.size} to`} /></td>
        <td><select className="select-control" value={s.recommendations.automationLevel ?? "standard"} onChange={(e) => edit(i, { rec: { automationLevel: e.target.value } })} aria-label={`${s.size} automation`}>{["basic", "standard", "advanced", "enterprise"].map((l) => <option key={l}>{l}</option>)}</select></td>
        <td><input className="select-control narrow" type="number" min={0} max={100} value={s.recommendations.aiAgentCapacity ?? 0} onChange={(e) => edit(i, { rec: { aiAgentCapacity: Number(e.target.value) } })} aria-label={`${s.size} AI agents`} /></td>
        <td><button className="chip-button" onClick={() => void act(() => send(`/platform/catalog/sizes/${s.size}`, "PATCH", {
          label: s.label, minEmployees: s.minEmployees, maxEmployees: s.maxEmployees,
          recommendations: { automationLevel: s.recommendations.automationLevel ?? "standard", aiAgentCapacity: s.recommendations.aiAgentCapacity ?? 0, dashboard: s.recommendations.dashboard ?? "essentials", integrations: s.recommendations.integrations ?? [] },
        }), `${s.label} saved.`)}>Save</button></td>
      </tr>)}
    </tbody></table></div>
    <p className="muted" style={{ fontSize: 12 }}>To move a boundary, change the earlier size's upper limit first, then the next size's start.</p>
  </section>;
}

// ---------- Modules ----------

function ModulesTab({ catalog, act }: { catalog: Catalog; act: Act }) {
  const name = (key: string) => catalog.modules.find((m) => m.key === key)?.name ?? key;
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Module catalogue</div><div className="panel-description">Mark a module available once it's built. Dependencies and the feature switches a module controls change only through a release.</div></div></div>
    <div className="table-wrap"><table><thead><tr><th>Module</th><th>Needs</th><th>Controls</th><th>Organisations using</th><th>Availability</th></tr></thead><tbody>
      {catalog.modules.map((m) => <tr key={m.key}>
        <td><strong>{m.name}</strong>{m.core && <span className="badge blue" style={{ marginLeft: 6 }}>Core</span>}<div className="muted" style={{ fontSize: 11 }}>{m.key}</div></td>
        <td className="muted">{m.dependencies.map(name).join(", ") || "—"}</td>
        <td className="muted">{m.featureKeys.join(", ") || "—"}</td>
        <td>{m.organisationsEnabled}</td>
        <td>{m.core ? <span className="badge green">Available</span>
          : <select className="select-control" value={m.availability} aria-label={`Availability of ${m.name}`} onChange={(e) => {
              const next = e.target.value as Module["availability"];
              if (next === "RETIRED" && !window.confirm(`Retire ${m.name}? It disappears from onboarding, and organisations can no longer switch it on.`)) return;
              void act(() => send(`/platform/catalog/modules/${m.key}`, "PATCH", { availability: next }), `${m.name}: ${next.toLowerCase().replace("_", " ")}.`);
            }}><option value="AVAILABLE">Available</option><option value="COMING_SOON">Coming soon</option><option value="RETIRED">Retired</option></select>}</td>
      </tr>)}
    </tbody></table></div>
  </section>;
}

