"use client";

import { DragEvent, FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Columns3, List, PhoneCall, Plus, Target } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CustomFieldInputs, type FieldDef, type FieldValues } from "@/components/custom-fields";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Stage = { id: string; name: string; position: number; outcome: "OPEN" | "WON" | "LOST"; leadCount?: number };
type Pipeline = { id: string; name: string; isDefault: boolean; stages: Stage[] };
type Customer = { id: string; fullName: string; phone: string | null };
type Category = { id: string; name: string; color: string };
type Lead = { id: string; status: string; priority: string; source: string; createdAt: string; customer: Customer; stage: Stage; assignedUser: { fullName: string } | null; teamCategory: Category | null };
type Page<T> = { data: T[]; nextCursor: string | null };
type Source = { id: string; name: string };
type Member = { user: { id: string; fullName: string }; categoryId: string | null };
type TeamOverview = { members: Array<{ userId: string; fullName: string; status: string; category: Category | null }>; categories: Category[] };
/** Owner choices: the chosen team's members first, then everyone else. */
const ownerOptions = (members: Member[], teamId: string) => teamId ? [...members.filter((m) => m.categoryId === teamId), ...members.filter((m) => m.categoryId !== teamId)] : members;
type Score = { score: number; band: "hot" | "warm" | "cold"; reasons: string[] };
const BAND_BADGE = { hot: "green", warm: "amber", cold: "" } as const;
function ScoreBadge({ s }: { s?: Score }) {
  if (!s) return null;
  return <span className={`badge ${BAND_BADGE[s.band]}`} title={`Lead score ${s.score}/100\n${s.reasons.join("\n")}`}>{s.band} · {s.score}</span>;
}

const OUTCOME_COLOR = { OPEN: "", WON: "green", LOST: "amber" } as const;
const initialsOf = (name: string) => name.split(" ").map((part) => part[0]).slice(0, 2).join("").toUpperCase();
const emptyQuick = { fullName: "", phone: "", email: "", source: "Walk-in", priority: "NORMAL", assignedUserId: "", teamCategoryId: "" };

export default function LeadsPage() {
  const orgId = useOrganisationId();
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [pipelineId, setPipelineId] = useState("");
  const [leads, setLeads] = useState<Lead[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [teamFilter, setTeamFilter] = useState("");
  const [fieldDefs, setFieldDefs] = useState<FieldDef[]>([]);
  const [view, setView] = useState<"board" | "list">("board");
  const [panel, setPanel] = useState<"" | "quick" | "existing">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [quick, setQuick] = useState(emptyQuick);
  const [quickFields, setQuickFields] = useState<FieldValues>({});
  const [form, setForm] = useState({ customerId: "", stageId: "", source: "Manual entry", priority: "NORMAL", teamCategoryId: "", assignedUserId: "" });
  const [formFields, setFormFields] = useState<FieldValues>({});
  const [dragId, setDragId] = useState("");
  const [scores, setScores] = useState<Record<string, Score>>({});

  useEffect(() => { try { const v = localStorage.getItem("zyva_leads_view"); if (v === "list" || v === "board") setView(v); } catch {} }, []);
  // Opened from a team's card on the Team page: start filtered to that team.
  useEffect(() => { const team = new URLSearchParams(window.location.search).get("team"); if (team) setTeamFilter(team); }, []);
  const pipeline = pipelines.find((p) => p.id === pipelineId) ?? pipelines[0];
  const stages = useMemo(() => pipeline?.stages ?? [], [pipeline]);

  const loadSetup = useCallback(async () => {
    if (!orgId) return;
    try {
      const [p, s, m, f, c] = await Promise.all([
        api<Pipeline[]>(`/organisations/${orgId}/pipelines`), api<Source[]>(`/organisations/${orgId}/lead-sources`),
        api<TeamOverview>(`/organisations/${orgId}/team`), api<FieldDef[]>(`/organisations/${orgId}/custom-fields?entity=LEAD`),
        api<Page<Customer>>(`/organisations/${orgId}/customers?limit=100`),
      ]);
      setPipelines(p); setSources(s); setFieldDefs(f); setCustomers(c.data);
      setMembers(m.members.filter((x) => x.status === "ACTIVE").map((x) => ({ user: { id: x.userId, fullName: x.fullName }, categoryId: x.category?.id ?? null })));
      setCategories(m.categories);
      setPipelineId((prev) => prev && p.some((x) => x.id === prev) ? prev : (p.find((x) => x.isDefault) ?? p[0])?.id ?? "");
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load"); }
  }, [orgId]);
  useEffect(() => { void loadSetup(); }, [loadSetup]);

  const loadLeads = useCallback(async () => {
    if (!orgId || !pipeline) return;
    try {
      const [page, s] = await Promise.all([api<Page<Lead>>(`/organisations/${orgId}/leads?limit=200&pipelineId=${pipeline.id}${teamFilter ? `&teamCategoryId=${teamFilter}` : ""}`), api<Record<string, Score>>(`/organisations/${orgId}/reports/lead-scores?pipelineId=${pipeline.id}`).catch(() => ({}))]);
      setLeads(page.data); setScores(s);
    }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load leads"); }
  }, [orgId, pipeline, teamFilter]);
  useEffect(() => { void loadLeads(); }, [loadLeads]);
  useEffect(() => { setForm((f) => ({ ...f, stageId: stages.find((s) => s.outcome === "OPEN")?.id ?? "", customerId: f.customerId || customers[0]?.id || "" })); }, [stages, customers]);

  // Group leads by stage once per render: O(leads) with a Map, instead of filtering per column.
  const byStage = useMemo(() => {
    const map = new Map<string, Lead[]>(stages.map((s) => [s.id, []]));
    for (const lead of leads) map.get(lead.stage.id)?.push(lead);
    return map;
  }, [leads, stages]);

  async function move(leadId: string, stageId: string) {
    setError("");
    const before = leads;
    const target = stages.find((s) => s.id === stageId);
    if (target) setLeads((all) => all.map((l) => l.id === leadId ? { ...l, stage: target } : l)); // optimistic
    try { await api(`/organisations/${orgId}/leads/${leadId}`, { method: "PATCH", body: JSON.stringify({ stageId }) }); await loadLeads(); }
    catch (e) { setLeads(before); setError(e instanceof Error ? e.message : "Unable to move lead"); }
  }

  async function setTeam(leadId: string, teamCategoryId: string) {
    setError("");
    try { await api(`/organisations/${orgId}/leads/${leadId}`, { method: "PATCH", body: JSON.stringify({ teamCategoryId: teamCategoryId || null }) }); await loadLeads(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to change the team"); }
  }

  async function submitQuick(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      const result = await api<{ existingCustomer: boolean; customer: Customer }>(`/organisations/${orgId}/leads/quick`, { method: "POST", body: JSON.stringify({
        ...quick, phone: quick.phone || undefined, email: quick.email || undefined, assignedUserId: quick.assignedUserId || undefined, teamCategoryId: quick.teamCategoryId || undefined,
        pipelineId: pipeline?.id, customFields: quickFields,
      }) });
      setNotice(result.existingCustomer ? `${result.customer.fullName} was already a customer — new lead added to their record.` : `Lead created for ${result.customer.fullName}.`);
      setQuick(emptyQuick); setQuickFields({}); setPanel(""); await Promise.all([loadLeads(), loadSetup()]);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to save"); }
    finally { setBusy(false); }
  }

  async function submitExisting(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try { await api(`/organisations/${orgId}/leads`, { method: "POST", body: JSON.stringify({ ...form, teamCategoryId: form.teamCategoryId || undefined, assignedUserId: form.assignedUserId || undefined, customFields: formFields }) }); setPanel(""); setFormFields({}); await loadLeads(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to create lead"); }
    finally { setBusy(false); }
  }

  const onDrop = (stageId: string) => (e: DragEvent) => { e.preventDefault(); const id = dragId || e.dataTransfer.getData("text/plain"); setDragId(""); const lead = leads.find((l) => l.id === id); if (lead && lead.stage.id !== stageId) void move(id, stageId); };
  const setViewSaved = (v: "board" | "list") => { setView(v); try { localStorage.setItem("zyva_leads_view", v); } catch {} };

  return <AppShell section="Leads">
    <div className="page-head"><div><div className="eyebrow">Enquiry pipeline</div><h1>Leads</h1><p className="subhead">Track each enquiry from first contact to outcome. Drag a card to move it to another stage.</p></div>
      <div className="form-actions" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
        <button className="button" onClick={() => setPanel(panel === "quick" ? "" : "quick")}><PhoneCall size={15} /> New enquiry</button>
        <button className="button secondary" onClick={() => setPanel(panel === "existing" ? "" : "existing")}><Plus size={15} /> Lead for existing customer</button>
      </div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}

    {panel === "quick" && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title" style={{ marginBottom: 4 }}>New enquiry</div><p className="muted" style={{ marginTop: 0 }}>For walk-ins, phone calls and messages. If the phone or email matches an existing customer, the lead is added to that customer.</p>
      <form className="form-grid" onSubmit={submitQuick}>
        <div className="field"><label htmlFor="q-name">Name *</label><input id="q-name" required value={quick.fullName} onChange={(e) => setQuick({ ...quick, fullName: e.target.value })} /></div>
        <div className="field"><label htmlFor="q-phone">Phone</label><input id="q-phone" type="tel" value={quick.phone} onChange={(e) => setQuick({ ...quick, phone: e.target.value })} /></div>
        <div className="field"><label htmlFor="q-email">Email</label><input id="q-email" type="email" value={quick.email} onChange={(e) => setQuick({ ...quick, email: e.target.value })} /></div>
        <div className="field"><label htmlFor="q-source">Source</label><select id="q-source" className="select-control" value={quick.source} onChange={(e) => setQuick({ ...quick, source: e.target.value })}>{sources.map((s) => <option key={s.id}>{s.name}</option>)}</select></div>
        {categories.length > 0 && <div className="field"><label htmlFor="q-team">Team</label><select id="q-team" className="select-control" value={quick.teamCategoryId} onChange={(e) => setQuick({ ...quick, teamCategoryId: e.target.value })}><option value="">No team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>}
        <div className="field"><label htmlFor="q-owner">Owner</label><select id="q-owner" className="select-control" value={quick.assignedUserId} onChange={(e) => setQuick({ ...quick, assignedUserId: e.target.value })}><option value="">Unassigned</option>{ownerOptions(members, quick.teamCategoryId).map((m) => <option key={m.user.id} value={m.user.id}>{m.user.fullName}{quick.teamCategoryId && m.categoryId !== quick.teamCategoryId ? " (other team)" : ""}</option>)}</select></div>
        <div className="field"><label htmlFor="q-priority">Priority</label><select id="q-priority" className="select-control" value={quick.priority} onChange={(e) => setQuick({ ...quick, priority: e.target.value })}>{["LOW", "NORMAL", "HIGH", "URGENT"].map((p) => <option key={p} value={p}>{p[0] + p.slice(1).toLowerCase()}</option>)}</select></div>
        <CustomFieldInputs defs={fieldDefs} values={quickFields} onChange={setQuickFields} />
        <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : `Add to ${pipeline?.name ?? "pipeline"}`}</button><button type="button" className="button secondary" onClick={() => setPanel("")}>Cancel</button></div>
        <p className="form-hint">Do not record symptoms, diagnoses or treatment details.</p>
      </form></div>}

    {panel === "existing" && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title" style={{ marginBottom: 15 }}>New lead for an existing customer</div>{customers.length ? <form className="form-grid" onSubmit={submitExisting}>
      <div className="field"><label htmlFor="lead-customer">Customer</label><select id="lead-customer" className="select-control" value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })}>{customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}{c.phone ? ` · ${c.phone}` : ""}</option>)}</select></div>
      <div className="field"><label htmlFor="lead-stage">Stage</label><select id="lead-stage" className="select-control" value={form.stageId} onChange={(e) => setForm({ ...form, stageId: e.target.value })}>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
      <div className="field"><label htmlFor="lead-source">Source</label><select id="lead-source" className="select-control" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>{sources.map((s) => <option key={s.id}>{s.name}</option>)}</select></div>
      {categories.length > 0 && <div className="field"><label htmlFor="lead-team">Team</label><select id="lead-team" className="select-control" value={form.teamCategoryId} onChange={(e) => setForm({ ...form, teamCategoryId: e.target.value })}><option value="">No team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>}
      <div className="field"><label htmlFor="lead-owner">Owner</label><select id="lead-owner" className="select-control" value={form.assignedUserId} onChange={(e) => setForm({ ...form, assignedUserId: e.target.value })}><option value="">Unassigned</option>{ownerOptions(members, form.teamCategoryId).map((m) => <option key={m.user.id} value={m.user.id}>{m.user.fullName}{form.teamCategoryId && m.categoryId !== form.teamCategoryId ? " (other team)" : ""}</option>)}</select></div>
      <div className="field"><label htmlFor="lead-priority">Priority</label><select id="lead-priority" className="select-control" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>{["LOW", "NORMAL", "HIGH", "URGENT"].map((p) => <option key={p} value={p}>{p[0] + p.slice(1).toLowerCase()}</option>)}</select></div>
      <CustomFieldInputs defs={fieldDefs} values={formFields} onChange={setFormFields} />
      <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Create lead"}</button><button type="button" className="button secondary" onClick={() => setPanel("")}>Cancel</button></div>
    </form> : <div className="empty"><strong>Add a customer first</strong><p>Or use “New enquiry”, which creates the customer for you.</p></div>}</div>}

    <div className="panel">
      <div className="panel-heading" style={{ flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <select aria-label="Pipeline" className="select-control" value={pipeline?.id ?? ""} onChange={(e) => setPipelineId(e.target.value)}>{pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}{p.isDefault ? " (default)" : ""}</option>)}</select>
          {categories.length > 0 && <select aria-label="Team" className="select-control" value={teamFilter} onChange={(e) => setTeamFilter(e.target.value)}><option value="">All teams</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}<option value="none">No team</option></select>}
          <span className="badge">{leads.length} leads</span>
          <Link href="/settings/pipelines" className="customer-link" style={{ fontSize: 11 }}>Edit stages</Link>
        </div>
        <div className="form-actions" style={{ margin: 0 }}>
          <button className={`button secondary`} aria-pressed={view === "board"} onClick={() => setViewSaved("board")}><Columns3 size={14} /> Board</button>
          <button className={`button secondary`} aria-pressed={view === "list"} onClick={() => setViewSaved("list")}><List size={14} /> List</button>
        </div>
      </div>
      {view === "board" ? <div className="kanban">{stages.map((stage) => {
        const items = byStage.get(stage.id) ?? [];
        return <section key={stage.id} className="kanban-col" onDragOver={(e) => e.preventDefault()} onDrop={onDrop(stage.id)} aria-label={stage.name}>
          <div className="kanban-head"><span>{stage.name}</span><span className={`badge ${OUTCOME_COLOR[stage.outcome]}`}>{items.length}</span></div>
          {items.map((lead) => <article key={lead.id} className={`kanban-card ${dragId === lead.id ? "dragging" : ""}`} draggable onDragStart={(e) => { setDragId(lead.id); e.dataTransfer.setData("text/plain", lead.id); }} onDragEnd={() => setDragId("")}>
            <div className="kanban-title"><div className="person-name" title={lead.customer.fullName}>{lead.customer.fullName}</div><ScoreBadge s={scores[lead.id]} /></div>
            <div className="person-meta">{lead.source} · {new Date(lead.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</div>
            {/* Normal and low priority are the default, so only high and urgent get a tag */}
            {(lead.teamCategory || lead.priority === "URGENT" || lead.priority === "HIGH") && <div className="kanban-tags">
              {(lead.priority === "URGENT" || lead.priority === "HIGH") && <span className="badge amber">{lead.priority.toLowerCase()}</span>}
              {lead.teamCategory && <span className={`category-chip ${lead.teamCategory.color}`}>{lead.teamCategory.name}</span>}
            </div>}
            <div className="kanban-meta">
              <span className="kanban-owner" title={lead.assignedUser?.fullName ?? "Unassigned"}><span className={`mini-avatar ${lead.assignedUser ? "" : "none"}`}>{lead.assignedUser ? initialsOf(lead.assignedUser.fullName) : "–"}</span><span>{lead.assignedUser?.fullName ?? "Unassigned"}</span></span>
              <select aria-label={`Move ${lead.customer.fullName}`} className="kanban-move" value={lead.stage.id} onChange={(e) => void move(lead.id, e.target.value)}>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
            </div>
          </article>)}
          {!items.length && <div className="kanban-empty">Drop leads here</div>}
        </section>;
      })}</div>
      : leads.length ? <div className="table-wrap"><table><thead><tr><th>Customer</th><th>Source</th><th>Stage</th><th>Priority</th><th>Team</th><th>Owner</th><th>Created</th></tr></thead><tbody>{leads.map((lead) => <tr key={lead.id}><td><div className="person-cell"><span className="person-dot"><Target size={13} /></span><span><span className="person-name">{lead.customer.fullName}</span><span className="person-meta" style={{ display: "block" }}>{lead.customer.phone || "—"}</span></span></div></td><td>{lead.source}</td><td><select aria-label={`Stage for ${lead.customer.fullName}`} className="select-control" value={lead.stage.id} onChange={(e) => void move(lead.id, e.target.value)}>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></td><td><span className={`badge ${lead.priority === "URGENT" || lead.priority === "HIGH" ? "amber" : ""}`}>{lead.priority.toLowerCase()}</span></td><td>{categories.length ? <select aria-label={`Team for ${lead.customer.fullName}`} className="select-control" value={lead.teamCategory?.id ?? ""} onChange={(e) => void setTeam(lead.id, e.target.value)}><option value="">No team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select> : <span className="muted">—</span>}</td><td>{lead.assignedUser?.fullName || "Unassigned"}</td><td>{new Date(lead.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</td></tr>)}</tbody></table></div>
      : <div className="empty"><div className="empty-icon"><Target size={17} /></div><strong>No leads in this pipeline yet</strong><p>Use “New enquiry” to log a walk-in, call or message.</p></div>}
    </div>
  </AppShell>;
}
