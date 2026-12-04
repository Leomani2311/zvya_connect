"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Star, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Outcome = "OPEN" | "WON" | "LOST";
type Stage = { id: string; name: string; position: number; outcome: Outcome; leadCount: number };
type Pipeline = { id: string; name: string; isDefault: boolean; archivedAt: string | null; stages: Stage[] };
const OUTCOME_LABEL: Record<Outcome, string> = { OPEN: "Open", WON: "Won (converted)", LOST: "Lost" };

export default function PipelinesPage() {
  const orgId = useOrganisationId();
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [selected, setSelected] = useState("");
  const [names, setNames] = useState<Record<string, string>>({});
  const [newStage, setNewStage] = useState({ name: "", outcome: "OPEN" as Outcome });
  const [newPipeline, setNewPipeline] = useState("");
  const [deleting, setDeleting] = useState<{ stage: Stage; moveTo: string } | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    const list = await api<Pipeline[]>(`/organisations/${orgId}/pipelines?includeArchived=true`);
    setPipelines(list); setSelected((s) => s && list.some((p) => p.id === s) ? s : list.find((p) => p.isDefault)?.id ?? list[0]?.id ?? "");
    setNames({});
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  const pipeline = pipelines.find((p) => p.id === selected);

  async function run(action: () => Promise<unknown>, ok?: string) {
    setError(""); setMessage("");
    try { await action(); if (ok) setMessage(ok); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
  }
  const base = `/organisations/${orgId}`;
  const move = (index: number, delta: number) => pipeline && run(() => {
    const ids = pipeline.stages.map((s) => s.id); const j = index + delta;
    [ids[index], ids[j]] = [ids[j]!, ids[index]!];
    return api(`${base}/pipelines/${pipeline.id}/stage-order`, { method: "PUT", body: JSON.stringify({ stageIds: ids }) });
  });

  return <AppShell section="Pipelines">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Pipelines & stages</h1><p className="subhead">Create a pipeline for each service you sell, and set the stages an enquiry moves through. “Won” and “Lost” stages close the lead. Only owners and admins can change these.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {message && <div className="form-message success" role="status">{message}</div>}
    <div className="content-grid">
      <section className="panel">
        <div className="panel-heading"><div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <select aria-label="Pipeline" className="select-control" value={selected} onChange={(e) => setSelected(e.target.value)}>{pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}{p.isDefault ? " (default)" : ""}{p.archivedAt ? " (archived)" : ""}</option>)}</select>
          {pipeline && !pipeline.isDefault && !pipeline.archivedAt && <button className="chip-button" onClick={() => void run(() => api(`${base}/pipelines/${pipeline.id}`, { method: "PATCH", body: JSON.stringify({ isDefault: true }) }), "Default pipeline changed")}><Star size={11} /> Make default</button>}
          {pipeline && !pipeline.isDefault && <button className="chip-button" onClick={() => void run(() => api(`${base}/pipelines/${pipeline.id}`, { method: "PATCH", body: JSON.stringify({ archived: !pipeline.archivedAt }) }))}>{pipeline.archivedAt ? "Restore" : "Archive"}</button>}
        </div></div>
        {pipeline && <>
          {pipeline.stages.map((stage, i) => <div className="stage-row" key={stage.id}>
            <span style={{ display: "flex", gap: 2 }}><button className="chip-button" aria-label="Move up" disabled={i === 0} onClick={() => void move(i, -1)}><ArrowUp size={11} /></button><button className="chip-button" aria-label="Move down" disabled={i === pipeline.stages.length - 1} onClick={() => void move(i, 1)}><ArrowDown size={11} /></button></span>
            <input aria-label="Stage name" value={names[stage.id] ?? stage.name} onChange={(e) => setNames({ ...names, [stage.id]: e.target.value })} onBlur={() => { const n = names[stage.id]?.trim(); if (n && n !== stage.name) void run(() => api(`${base}/stages/${stage.id}`, { method: "PATCH", body: JSON.stringify({ name: n }) })); }} />
            <select aria-label="Outcome" value={stage.outcome} onChange={(e) => void run(() => api(`${base}/stages/${stage.id}`, { method: "PATCH", body: JSON.stringify({ outcome: e.target.value }) }), stage.leadCount ? `${stage.leadCount} lead(s) in “${stage.name}” updated` : undefined)}>{(["OPEN", "WON", "LOST"] as const).map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>)}</select>
            <span style={{ display: "flex", gap: 6, alignItems: "center" }}><span className="badge">{stage.leadCount} leads</span><button className="chip-button" aria-label={`Delete ${stage.name}`} onClick={() => stage.leadCount ? setDeleting({ stage, moveTo: pipeline.stages.find((s) => s.id !== stage.id)?.id ?? "" }) : void run(() => api(`${base}/stages/${stage.id}`, { method: "DELETE" }))}><Trash2 size={11} /></button></span>
          </div>)}
          {deleting && <div className="form-message" style={{ marginTop: 10 }}>Move the {deleting.stage.leadCount} lead(s) in “{deleting.stage.name}” to{" "}
            <select className="select-control" value={deleting.moveTo} onChange={(e) => setDeleting({ ...deleting, moveTo: e.target.value })}>{pipelines.flatMap((p) => p.stages.filter((s) => s.id !== deleting.stage.id).map((s) => <option key={s.id} value={s.id}>{p.name} › {s.name}</option>))}</select>{" "}
            <button className="chip-button" onClick={() => { const d = deleting; setDeleting(null); void run(() => api(`${base}/stages/${d.stage.id}?moveTo=${d.moveTo}`, { method: "DELETE" }), "Stage deleted"); }}>Move and delete</button> <button className="chip-button" onClick={() => setDeleting(null)}>Cancel</button></div>}
          <form className="form-actions" style={{ marginTop: 14, flexWrap: "wrap" }} onSubmit={(e: FormEvent) => { e.preventDefault(); const s = newStage; setNewStage({ name: "", outcome: "OPEN" }); void run(() => api(`${base}/pipelines/${pipeline.id}/stages`, { method: "POST", body: JSON.stringify(s) })); }}>
            <div className="field" style={{ margin: 0 }}><input aria-label="New stage name" required maxLength={80} placeholder="New stage, e.g. Consult booked" value={newStage.name} onChange={(e) => setNewStage({ ...newStage, name: e.target.value })} /></div>
            <select aria-label="New stage outcome" className="select-control" value={newStage.outcome} onChange={(e) => setNewStage({ ...newStage, outcome: e.target.value as Outcome })}>{(["OPEN", "WON", "LOST"] as const).map((o) => <option key={o} value={o}>{OUTCOME_LABEL[o]}</option>)}</select>
            <button className="button"><Plus size={14} /> Add stage</button>
          </form>
        </>}
      </section>
      <section className="panel">
        <div className="panel-title" style={{ marginBottom: 8 }}>New pipeline</div>
        <p className="muted">For example one per service: “Dental implants”, “Skin treatments”, “Health check packages”. It starts with New Lead, Contacted, Converted and Lost, which you can then edit.</p>
        <form className="form-actions" style={{ flexWrap: "wrap" }} onSubmit={(e) => { e.preventDefault(); const n = newPipeline; setNewPipeline(""); void run(async () => { const p = await api<Pipeline>(`${base}/pipelines`, { method: "POST", body: JSON.stringify({ name: n }) }); setSelected(p.id); }, "Pipeline created"); }}>
          <div className="field" style={{ margin: 0 }}><input aria-label="Pipeline name" required maxLength={80} placeholder="Pipeline name" value={newPipeline} onChange={(e) => setNewPipeline(e.target.value)} /></div>
          <button className="button"><Plus size={14} /> Create</button>
        </form>
      </section>
    </div>
  </AppShell>;
}
