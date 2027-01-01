"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Archive, ArrowDown, ArrowUp, ChevronRight, GripVertical, Plus, RotateCcw, Star, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SidePanel } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Outcome = "OPEN" | "WON" | "LOST";
type Stage = { id: string; name: string; position: number; outcome: Outcome; leadCount: number };
type Pipeline = { id: string; name: string; isDefault: boolean; archivedAt: string | null; stages: Stage[] };
const OUTCOMES: Array<[Outcome, string]> = [["OPEN", "Open"], ["WON", "Won"], ["LOST", "Lost"]];

type Template = { key: string; name: string; description: string; industry: string; industryName: string; suggested: boolean; stages: Array<{ name: string; outcome: Outcome }> };
type Library = { business: { industry: string; industryName: string; category: string | null; categoryName: string | null } | null; industries: Array<{ key: string; name: string }>; data: Template[] };

export default function PipelinesPage() {
  const orgId = useOrganisationId();
  const base = `/organisations/${orgId}`;
  const [pipelines, setPipelines] = useState<Pipeline[] | null>(null);
  const [selected, setSelected] = useState("");
  const [names, setNames] = useState<Record<string, string>>({});
  const [pipelineName, setPipelineName] = useState<string | null>(null);
  const [newStage, setNewStage] = useState({ name: "", outcome: "OPEN" as Outcome });
  const [deleting, setDeleting] = useState<{ stage: Stage; moveTo: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [dragId, setDragId] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    const list = await api<Pipeline[]>(`/organisations/${orgId}/pipelines?includeArchived=true`);
    setPipelines(list); setSelected((s) => s && list.some((p) => p.id === s) ? s : list.find((p) => p.isDefault)?.id ?? list[0]?.id ?? "");
    setNames({}); setPipelineName(null);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  const pipeline = pipelines?.find((p) => p.id === selected);

  async function run(action: () => Promise<unknown>, ok?: string) {
    setError(""); setMessage("");
    try { await action(); if (ok) setMessage(ok); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
  }
  const reorder = (ids: string[]) => pipeline && run(() => api(`${base}/pipelines/${pipeline.id}/stage-order`, { method: "PUT", body: JSON.stringify({ stageIds: ids }) }));
  const move = (index: number, delta: number) => {
    if (!pipeline) return;
    const ids = pipeline.stages.map((s) => s.id); const j = index + delta;
    [ids[index], ids[j]] = [ids[j]!, ids[index]!];
    void reorder(ids);
  };
  function dropOn(targetId: string) {
    if (!pipeline || !dragId || dragId === targetId) return;
    const ids = pipeline.stages.map((s) => s.id).filter((id) => id !== dragId);
    ids.splice(ids.indexOf(targetId), 0, dragId);
    setDragId(""); void reorder(ids);
  }
  const active = pipelines?.filter((p) => !p.archivedAt) ?? [];
  const archived = pipelines?.filter((p) => p.archivedAt) ?? [];
  const leadsIn = (p: Pipeline) => p.stages.reduce((n, s) => n + s.leadCount, 0);
  const openIn = (p: Pipeline) => p.stages.filter((s) => s.outcome === "OPEN").reduce((n, s) => n + s.leadCount, 0);

  return <AppShell section="Pipelines">
    <div className="page-head">
      <div><h1>Pipelines & stages</h1><p>The steps an enquiry moves through, one pipeline for each thing you sell. Won and lost stages close a lead. Only owners and admins can change these.</p></div>
      <button className="button" onClick={() => setCreating(true)}><Plus size={15} /> New pipeline</button>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
    {message && <div className="form-message success" role="status" style={{ marginBottom: 16 }}>{message}</div>}

    {!pipelines ? <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div> : <div className="pipeline-layout">
      <nav className="pipeline-rail" aria-label="Pipelines">
        {active.map((p) => <button type="button" key={p.id} className={`pipeline-card ${p.id === selected ? "on" : ""}`} onClick={() => setSelected(p.id)}>
          <span className="pipeline-card-name">{p.name}{p.isDefault && <span className="badge">Default</span>}</span>
          <span className="pipeline-card-meta">{p.stages.length} stages · {openIn(p).toLocaleString("en-IN")} open leads</span>
          <span className="pipeline-mini" aria-hidden="true">{p.stages.map((s) => <i key={s.id} className={`o-${s.outcome.toLowerCase()}`} />)}</span>
        </button>)}
        {archived.length > 0 && <><div className="prospect-nav-head">Archived</div>{archived.map((p) => <button type="button" key={p.id} className={`pipeline-card archived ${p.id === selected ? "on" : ""}`} onClick={() => setSelected(p.id)}><span className="pipeline-card-name">{p.name}</span><span className="pipeline-card-meta">{leadsIn(p).toLocaleString("en-IN")} leads</span></button>)}</>}
      </nav>

      {pipeline && <section className="panel pipeline-editor">
        <div className="pipeline-head">
          <input aria-label="Pipeline name" className="pipeline-title-input" maxLength={80} value={pipelineName ?? pipeline.name} onChange={(e) => setPipelineName(e.target.value)}
            onBlur={() => { const n = pipelineName?.trim(); if (n && n !== pipeline.name) void run(() => api(`${base}/pipelines/${pipeline.id}`, { method: "PATCH", body: JSON.stringify({ name: n }) }), "Pipeline renamed"); else setPipelineName(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
          <div className="pipeline-actions">
            {pipeline.isDefault ? <span className="default-note"><Star size={13} aria-hidden="true" />Default for new leads</span>
              : !pipeline.archivedAt && <button className="button secondary compact" onClick={() => void run(() => api(`${base}/pipelines/${pipeline.id}`, { method: "PATCH", body: JSON.stringify({ isDefault: true }) }), "Default pipeline changed")}><Star size={14} /> Make default</button>}
            {!pipeline.isDefault && <button className="button secondary compact" onClick={() => void run(() => api(`${base}/pipelines/${pipeline.id}`, { method: "PATCH", body: JSON.stringify({ archived: !pipeline.archivedAt }) }), pipeline.archivedAt ? "Pipeline restored" : "Pipeline archived")}>{pipeline.archivedAt ? <><RotateCcw size={14} /> Restore</> : <><Archive size={14} /> Archive</>}</button>}
          </div>
        </div>

        <ol className="journey" aria-label="How a lead moves through this pipeline">
          {pipeline.stages.filter((s) => s.outcome === "OPEN").map((s, i) => <li key={s.id} className="journey-step"><span className="journey-num">{i + 1}</span><span className="journey-name">{s.name}</span><span className="journey-count">{s.leadCount.toLocaleString("en-IN")}</span><ChevronRight size={14} className="journey-arrow" aria-hidden="true" /></li>)}
          <li className="journey-ends">{pipeline.stages.filter((s) => s.outcome !== "OPEN").map((s) => <span key={s.id} className={`journey-end o-${s.outcome.toLowerCase()}`}>{s.name}<b>{s.leadCount.toLocaleString("en-IN")}</b></span>)}
            {!pipeline.stages.some((s) => s.outcome === "WON") && <span className="journey-end missing">No won stage</span>}</li>
        </ol>

        <div className="stage-list-head"><span /><span>Stage</span><span>Closes the lead as</span><span>Leads</span><span /></div>
        <ul className="stage-list">{pipeline.stages.map((stage, i) => <li key={stage.id} className={`stage-item ${dragId === stage.id ? "dragging" : ""}`} draggable onDragStart={() => setDragId(stage.id)} onDragEnd={() => setDragId("")} onDragOver={(e) => e.preventDefault()} onDrop={() => dropOn(stage.id)}>
          <span className="stage-order">
            <GripVertical size={15} className="stage-grip" aria-hidden="true" />
            <button className="icon-button small" aria-label={`Move ${stage.name} up`} disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={13} /></button>
            <button className="icon-button small" aria-label={`Move ${stage.name} down`} disabled={i === pipeline.stages.length - 1} onClick={() => move(i, 1)}><ArrowDown size={13} /></button>
          </span>
          <input aria-label="Stage name" className="stage-name-input" maxLength={80} value={names[stage.id] ?? stage.name} onChange={(e) => setNames({ ...names, [stage.id]: e.target.value })} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
            onBlur={() => { const n = names[stage.id]?.trim(); if (n && n !== stage.name) void run(() => api(`${base}/stages/${stage.id}`, { method: "PATCH", body: JSON.stringify({ name: n }) })); }} />
          <div className="outcome-toggle" role="radiogroup" aria-label={`${stage.name}: outcome`}>{OUTCOMES.map(([o, l]) => <button type="button" key={o} role="radio" aria-checked={stage.outcome === o} className={`o-${o.toLowerCase()}`}
            onClick={() => { if (stage.outcome !== o) void run(() => api(`${base}/stages/${stage.id}`, { method: "PATCH", body: JSON.stringify({ outcome: o }) }), stage.leadCount ? `${stage.leadCount} lead${stage.leadCount === 1 ? "" : "s"} in "${stage.name}" updated` : undefined); }}>{l}</button>)}</div>
          <span className="stage-count">{stage.leadCount.toLocaleString("en-IN")}</span>
          <button className="icon-button small" aria-label={`Delete ${stage.name}`} title="Delete stage" onClick={() => stage.leadCount ? setDeleting({ stage, moveTo: pipeline.stages.find((s) => s.id !== stage.id)?.id ?? "" }) : void run(() => api(`${base}/stages/${stage.id}`, { method: "DELETE" }), "Stage deleted")}><Trash2 size={14} /></button>
          {deleting?.stage.id === stage.id && <div className="stage-delete">
            <span>Move its {stage.leadCount.toLocaleString("en-IN")} lead{stage.leadCount === 1 ? "" : "s"} to</span>
            <select className="select-control compact" value={deleting.moveTo} onChange={(e) => setDeleting({ ...deleting, moveTo: e.target.value })}>{pipelines.filter((p) => !p.archivedAt || p.id === pipeline.id).flatMap((p) => p.stages.filter((s) => s.id !== stage.id).map((s) => <option key={s.id} value={s.id}>{p.id === pipeline.id ? s.name : `${p.name} › ${s.name}`}</option>))}</select>
            <button className="button compact danger" onClick={() => { const d = deleting; setDeleting(null); void run(() => api(`${base}/stages/${d.stage.id}?moveTo=${d.moveTo}`, { method: "DELETE" }), "Stage deleted and leads moved"); }}>Move and delete</button>
            <button className="button secondary compact" onClick={() => setDeleting(null)}>Cancel</button>
          </div>}
        </li>)}</ul>

        <form className="stage-add" onSubmit={(e: FormEvent) => { e.preventDefault(); const s = newStage; setNewStage({ name: "", outcome: "OPEN" }); void run(() => api(`${base}/pipelines/${pipeline.id}/stages`, { method: "POST", body: JSON.stringify(s) })); }}>
          <Plus size={15} className="muted" aria-hidden="true" />
          <input aria-label="New stage name" required maxLength={80} placeholder="Add a stage, e.g. Quote sent" value={newStage.name} onChange={(e) => setNewStage({ ...newStage, name: e.target.value })} />
          <div className="outcome-toggle" role="radiogroup" aria-label="New stage outcome">{OUTCOMES.map(([o, l]) => <button type="button" key={o} role="radio" aria-checked={newStage.outcome === o} className={`o-${o.toLowerCase()}`} onClick={() => setNewStage({ ...newStage, outcome: o })}>{l}</button>)}</div>
          <button className="button compact" disabled={!newStage.name.trim()}>Add</button>
        </form>
        <p className="form-hint" style={{ margin: 0 }}>Drag stages to reorder them. Changing a stage to won or lost also updates the leads already in it.</p>
      </section>}
    </div>}

    {creating && <NewPipeline base={base} onClose={() => setCreating(false)} onCreated={async (id) => { setCreating(false); setMessage("Pipeline created"); await load(); setSelected(id); }} />}
  </AppShell>;
}

function NewPipeline({ base, onClose, onCreated }: { base: string; onClose: () => void; onCreated: (id: string) => Promise<void> }) {
  const [library, setLibrary] = useState<Library | null>(null);
  const [industry, setIndustry] = useState("");
  const [chosen, setChosen] = useState<Template | null>(null);
  const [name, setName] = useState("");
  const [named, setNamed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    api<Library>(`${base}/pipeline-templates`).then((l) => {
      setLibrary(l);
      const first = l.data[0] ?? null;
      setIndustry(l.data.some((t) => t.suggested) ? "suggested" : "general");
      setChosen(first); if (first) setName(first.name);
    }).catch((e) => setError(e instanceof Error ? e.message : "Unable to load templates"));
  }, [base]);
  const shown = library ? library.data.filter((t) => industry === "suggested" ? t.suggested : t.industry === industry) : [];
  function pick(t: Template) { setChosen(t); if (!named) setName(t.name); }
  async function create(e: FormEvent) {
    e.preventDefault(); if (!chosen) return;
    setBusy(true); setError("");
    try { const p = await api<{ id: string }>(`${base}/pipelines`, { method: "POST", body: JSON.stringify({ name, stages: chosen.stages }) }); await onCreated(p.id); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to create the pipeline"); setBusy(false); }
  }
  const hasSuggested = !!library?.data.some((t) => t.suggested);
  const forWhom = library?.business ? library.business.categoryName ?? library.business.industryName : null;
  return <SidePanel title="New pipeline" onClose={onClose}>
    <form className="side-panel-body" onSubmit={(e) => void create(e)}>
      <div className="field"><span>Start from a template</span>
        {!library ? <span className="skeleton" style={{ height: 14, width: "50%" }} /> : <>
          <div className="chip-row" role="group" aria-label="Business type">
            {hasSuggested && <button type="button" className={`reason-chip ${industry === "suggested" ? "on" : ""}`} aria-pressed={industry === "suggested"} onClick={() => setIndustry("suggested")}>For {forWhom ?? "your business"}</button>}
            {library.industries.map((i) => <button type="button" key={i.key} className={`reason-chip ${industry === i.key ? "on" : ""}`} aria-pressed={industry === i.key} onClick={() => setIndustry(i.key)}>{i.name}</button>)}
          </div>
          <div className="template-pick" role="radiogroup" aria-label="Templates">{shown.map((t) => <button type="button" key={t.key} role="radio" aria-checked={chosen?.key === t.key} className="template-option" onClick={() => pick(t)}>
            <span className="plain-main"><span className="plain-title">{t.name}</span><span className="plain-meta">{t.description}</span>
              <span className="preset-stages">{t.stages.map((s) => <span key={s.name} className={`preset-stage o-${s.outcome.toLowerCase()}`}>{s.name}</span>)}</span></span>
          </button>)}</div>
          {!library.business && <span className="form-hint">Templates for your industry appear first once your business type is set during onboarding.</span>}
        </>}
      </div>
      <div className="field"><label htmlFor="p-name">Name</label><input id="p-name" required maxLength={80} value={name} onChange={(e) => { setName(e.target.value); setNamed(true); }} placeholder="What it's for, e.g. Website projects" />
        <span className="form-hint">You can rename, add, remove and reorder stages afterwards.</span></div>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="form-actions"><button className="button" disabled={busy || !chosen}>{busy ? "Creating…" : "Create pipeline"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </SidePanel>;
}
