"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Plus, Trash2, Zap } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Action = { type: "ASSIGN_ROUND_ROBIN"; userIds: string[]; teamCategoryId?: string; onShiftOnly?: boolean } | { type: "SET_TEAM_CATEGORY"; teamCategoryId: string } | { type: "CREATE_TASK"; title: string; dueInHours: number; assignTo: string } | { type: "SET_PRIORITY"; priority: string };
type Category = { id: string; name: string; memberCount: number };
type Rule = { id: string; name: string; active: boolean; trigger: "LEAD_CREATED" | "LEAD_STAGE_CHANGED"; conditions: { sources?: string[]; pipelineId?: string; toStageId?: string }; actions: Action[]; runCount: number; lastRunAt: string | null };
type Member = { user: { id: string; fullName: string } };
type Stage = { id: string; name: string };
type Pipeline = { id: string; name: string; stages: Stage[] };
type Source = { id: string; name: string };

const blank = { name: "", trigger: "LEAD_CREATED" as Rule["trigger"], sources: [] as string[], pipelineId: "", toStageId: "",
  rr: false, rrMode: "team" as "team" | "people", rrTeam: "", rrUsers: [] as string[], rrOnShift: true, setTeam: false, team: "", task: false, taskTitle: "Call the new enquiry", taskHours: 1, taskAssign: "LEAD_OWNER", prio: false, priority: "HIGH" };

export default function AutomationPage() {
  const orgId = useOrganisationId();
  const [rules, setRules] = useState<Rule[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [form, setForm] = useState(blank);
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState("");
  const base = `/organisations/${orgId}`;

  const load = useCallback(async () => {
    if (!orgId) return;
    const [r, m, p, s, t] = await Promise.all([api<Rule[]>(`/organisations/${orgId}/automations`), api<Member[]>(`/organisations/${orgId}/members`), api<Pipeline[]>(`/organisations/${orgId}/pipelines`), api<Source[]>(`/organisations/${orgId}/lead-sources`), api<{ categories: Category[] }>(`/organisations/${orgId}/team`)]);
    setRules(r); setMembers(m); setPipelines(p); setSources(s); setCategories(t.categories);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  async function run(action: () => Promise<unknown>) { setError(""); try { await action(); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } }

  const nameOf = useMemo(() => new Map(members.map((m) => [m.user.id, m.user.fullName])), [members]);
  const teamName = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const stageName = useMemo(() => new Map(pipelines.flatMap((p) => p.stages.map((s) => [s.id, `${p.name} › ${s.name}`] as const))), [pipelines]);
  const toggle = (list: string[], v: string) => list.includes(v) ? list.filter((x) => x !== v) : [...list, v];

  function describe(r: Rule) {
    const when = r.trigger === "LEAD_CREATED" ? "When a lead is created" : `When a lead moves to ${r.conditions.toStageId ? stageName.get(r.conditions.toStageId) ?? "a stage" : "any stage"}`;
    const ifs = [r.conditions.sources?.length ? `source is ${r.conditions.sources.join(" or ")}` : "", r.conditions.pipelineId ? `in ${pipelines.find((p) => p.id === r.conditions.pipelineId)?.name ?? "a pipeline"}` : ""].filter(Boolean).join(" and ");
    const dos = r.actions.map((a) => a.type === "ASSIGN_ROUND_ROBIN" ? `assign in turn to ${a.teamCategoryId ? `the ${teamName.get(a.teamCategoryId) ?? "deleted"} team` : a.userIds.map((u) => nameOf.get(u) ?? "former member").join(", ")}${a.onShiftOnly ? " (people on shift)" : ""}` : a.type === "SET_TEAM_CATEGORY" ? `put it in the ${teamName.get(a.teamCategoryId) ?? "deleted"} team` : a.type === "CREATE_TASK" ? `add follow-up “${a.title}” due in ${a.dueInHours} h` : `set priority to ${a.priority.toLowerCase()}`);
    return `${when}${ifs ? ` and ${ifs}` : ""}: ${dos.join("; ")}.`;
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const actions: Action[] = [];
    if (form.setTeam && form.team) actions.push({ type: "SET_TEAM_CATEGORY", teamCategoryId: form.team });
    if (form.rr) actions.push(form.rrMode === "team" ? { type: "ASSIGN_ROUND_ROBIN", userIds: [], teamCategoryId: form.rrTeam, onShiftOnly: form.rrOnShift } : { type: "ASSIGN_ROUND_ROBIN", userIds: form.rrUsers, onShiftOnly: form.rrOnShift });
    if (form.prio) actions.push({ type: "SET_PRIORITY", priority: form.priority });
    if (form.task) actions.push({ type: "CREATE_TASK", title: form.taskTitle, dueInHours: form.taskHours, assignTo: form.taskAssign });
    if (!actions.length) { setError("Choose at least one action"); return; }
    if (form.rr && (form.rrMode === "team" ? !form.rrTeam : !form.rrUsers.length)) { setError("Choose who should receive leads in turn"); return; }
    if (form.setTeam && !form.team) { setError("Choose the team to put leads in"); return; }
    const conditions = { ...(form.sources.length ? { sources: form.sources } : {}), ...(form.pipelineId ? { pipelineId: form.pipelineId } : {}), ...(form.trigger === "LEAD_STAGE_CHANGED" && form.toStageId ? { toStageId: form.toStageId } : {}) };
    void run(async () => { await api(`${base}/automations`, { method: "POST", body: JSON.stringify({ name: form.name, trigger: form.trigger, conditions, actions }) }); setForm(blank); setShowForm(false); });
  }

  return <AppShell section="Automation">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Automation</h1><p className="subhead">Rules that run instantly when a lead is created or changes stage: share new enquiries fairly across the team, create the next follow-up, or raise priority.</p></div>
      <button className="button" onClick={() => setShowForm((v) => !v)}><Plus size={15} /> New rule</button></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {showForm && <form className="panel" style={{ marginBottom: 16 }} onSubmit={submit}>
      <div className="form-grid">
        <div className="field"><label htmlFor="r-name">Rule name</label><input id="r-name" required maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Share walk-ins between front desk" /></div>
        <div className="field"><label htmlFor="r-trigger">When</label><select id="r-trigger" className="select-control" value={form.trigger} onChange={(e) => setForm({ ...form, trigger: e.target.value as Rule["trigger"] })}><option value="LEAD_CREATED">A lead is created</option><option value="LEAD_STAGE_CHANGED">A lead moves to a stage</option></select></div>
        {form.trigger === "LEAD_STAGE_CHANGED" && <div className="field"><label htmlFor="r-stage">Stage</label><select id="r-stage" className="select-control" value={form.toStageId} onChange={(e) => setForm({ ...form, toStageId: e.target.value })}><option value="">Any stage</option>{pipelines.flatMap((p) => p.stages.map((s) => <option key={s.id} value={s.id}>{p.name} › {s.name}</option>))}</select></div>}
        <div className="field"><label htmlFor="r-pipeline">Only in pipeline</label><select id="r-pipeline" className="select-control" value={form.pipelineId} onChange={(e) => setForm({ ...form, pipelineId: e.target.value })}><option value="">Any pipeline</option>{pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
      </div>
      <div className="field"><span>Only for these sources (leave empty for all)</span><div className="check-grid">{sources.map((s) => <label key={s.id}><input type="checkbox" checked={form.sources.includes(s.name)} onChange={() => setForm({ ...form, sources: toggle(form.sources, s.name) })} /> {s.name}</label>)}</div></div>
      <div className="panel-title" style={{ margin: "8px 0" }}>Then</div>
      {categories.length > 0 && <div className="action-box"><label><input type="checkbox" checked={form.setTeam} onChange={(e) => setForm({ ...form, setTeam: e.target.checked })} /> <b>Put the lead in a team</b></label>
        {form.setTeam && <select className="select-control" aria-label="Team" value={form.team} onChange={(e) => setForm({ ...form, team: e.target.value })}><option value="">Choose a team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>}</div>}
      <div className="action-box"><label><input type="checkbox" checked={form.rr} onChange={(e) => setForm({ ...form, rr: e.target.checked })} /> <b>Assign in turn (round robin)</b> to unassigned leads</label>
        {form.rr && <>
          <div className="check-grid" role="radiogroup" aria-label="Assign to">
            <label><input type="radio" name="rr-mode" checked={form.rrMode === "team"} onChange={() => setForm({ ...form, rrMode: "team" })} /> Everyone in a team</label>
            <label><input type="radio" name="rr-mode" checked={form.rrMode === "people"} onChange={() => setForm({ ...form, rrMode: "people" })} /> Chosen people</label>
          </div>
          {form.rrMode === "team" ? (categories.length
            ? <select className="select-control" aria-label="Team to assign to" value={form.rrTeam} onChange={(e) => setForm({ ...form, rrTeam: e.target.value })}><option value="">Choose a team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.memberCount} member{c.memberCount === 1 ? "" : "s"})</option>)}</select>
            : <span className="muted">No teams yet. Create categories on the Team page.</span>)
            : <div className="check-grid">{members.map((m) => <label key={m.user.id}><input type="checkbox" checked={form.rrUsers.includes(m.user.id)} onChange={() => setForm({ ...form, rrUsers: toggle(form.rrUsers, m.user.id) })} /> {m.user.fullName}</label>)}</div>}
          <label><input type="checkbox" checked={form.rrOnShift} onChange={(e) => setForm({ ...form, rrOnShift: e.target.checked })} /> Only people on shift right now <span className="muted">(people without shifts always count; if nobody is on shift, everyone is used)</span></label>
          {form.rrMode === "team" && <span className="muted">New team members join the rotation automatically, and the lead is put in this team.</span>}
        </>}</div>
      <div className="action-box"><label><input type="checkbox" checked={form.prio} onChange={(e) => setForm({ ...form, prio: e.target.checked })} /> <b>Set priority</b></label>
        {form.prio && <select className="select-control" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>{["LOW", "NORMAL", "HIGH", "URGENT"].map((p) => <option key={p} value={p}>{p[0] + p.slice(1).toLowerCase()}</option>)}</select>}</div>
      <div className="action-box"><label><input type="checkbox" checked={form.task} onChange={(e) => setForm({ ...form, task: e.target.checked })} /> <b>Create a follow-up</b></label>
        {form.task && <div className="form-grid"><div className="field"><label htmlFor="t-title">Title</label><input id="t-title" maxLength={160} value={form.taskTitle} onChange={(e) => setForm({ ...form, taskTitle: e.target.value })} /></div>
          <div className="field"><label htmlFor="t-due">Due after (hours)</label><input id="t-due" type="number" min={0} max={1440} value={form.taskHours} onChange={(e) => setForm({ ...form, taskHours: Number(e.target.value) })} /></div>
          <div className="field"><label htmlFor="t-who">For</label><select id="t-who" className="select-control" value={form.taskAssign} onChange={(e) => setForm({ ...form, taskAssign: e.target.value })}><option value="LEAD_OWNER">The lead owner</option>{members.map((m) => <option key={m.user.id} value={m.user.id}>{m.user.fullName}</option>)}</select></div></div>}</div>
      <div className="form-actions" style={{ marginTop: 12 }}><button className="button">Save rule</button><button type="button" className="button secondary" onClick={() => setShowForm(false)}>Cancel</button></div>
      <p className="form-hint">Actions run in the order shown: team, then assignment, so a follow-up for “the lead owner” goes to the person just assigned.</p>
    </form>}
    <section className="panel">
      {rules.length ? rules.map((r) => <div className="task-row" key={r.id} style={{ alignItems: "center" }}>
        <Zap size={16} color={r.active ? "var(--brand-blue)" : "var(--faint)"} />
        <div style={{ flex: 1 }}><div className="task-title">{r.name} {!r.active && <span className="badge">paused</span>}</div><div className="task-meta">{describe(r)}</div><div className="task-meta">Ran {r.runCount} {r.runCount === 1 ? "time" : "times"}{r.lastRunAt ? ` · last ${new Date(r.lastRunAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}` : ""}</div></div>
        <button className="chip-button" onClick={() => void run(() => api(`${base}/automations/${r.id}`, { method: "PATCH", body: JSON.stringify({ active: !r.active }) }))}>{r.active ? "Pause" : "Resume"}</button>
        <button className="chip-button" aria-label={`Delete ${r.name}`} onClick={() => void run(() => api(`${base}/automations/${r.id}`, { method: "DELETE" }))}><Trash2 size={11} /></button>
      </div>) : <div className="empty"><div className="empty-icon"><Zap size={17} /></div><strong>No rules yet</strong><p>A common first rule: when a Walk-in or Phone call lead is created, assign it in turn to the front-desk team and add a follow-up due in 1 hour.</p></div>}
    </section>
  </AppShell>;
}
