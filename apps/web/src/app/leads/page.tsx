"use client";

import { DragEvent, FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Clock, Columns3, List, Package, PhoneCall, Plus, Target, UserRound } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CustomFieldInputs, type FieldDef, type FieldValues } from "@/components/custom-fields";
import { SidePanel } from "@/components/knowledge-items";
import { ScoreBadge, type Score } from "@/components/lead-score";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Stage = { id: string; name: string; position: number; outcome: "OPEN" | "WON" | "LOST"; leadCount?: number };
type Pipeline = { id: string; name: string; isDefault: boolean; stages: Stage[] };
type Customer = { id: string; fullName: string; phone: string | null; email?: string | null };
type Category = { id: string; name: string; color: string };
type SourceDetail = { platform?: string; campaignId?: string; formId?: string; utm?: Record<string, string> } | null;
type Lead = {
  id: string; status: string; priority: string; source: string; createdAt: string; customer: Customer; stage: Stage;
  assignedUser: { id?: string; fullName: string } | null; assignedUserId?: string | null; teamCategory: Category | null;
  enquiryMessage?: string | null; product?: { id: string; name: string } | null; firstContactAt?: string | null;
  lostReasonCode?: LostCode | null; lostReason?: string | null; sourceDetail?: SourceDetail;
};
type Page<T> = { data: T[]; nextCursor: string | null };
type Source = { id: string; name: string };
type Product = { id: string; name: string };
type Member = { user: { id: string; fullName: string }; categoryId: string | null };
type TeamOverview = { members: Array<{ userId: string; fullName: string; status: string; category: Category | null }>; categories: Category[] };

const LOST_REASONS = {
  PRICE: "Price", TIMING: "Not the right time", COMPETITOR: "Chose someone else", NO_RESPONSE: "Stopped responding",
  NOT_A_FIT: "Not a fit", NO_LONGER_NEEDED: "No longer needed", SPAM_OR_DUPLICATE: "Spam or duplicate", OTHER: "Other",
} as const;
type LostCode = keyof typeof LOST_REASONS;

/** Owner choices: the chosen team's members first, then everyone else. */
const ownerOptions = (members: Member[], teamId: string) => teamId ? [...members.filter((m) => m.categoryId === teamId), ...members.filter((m) => m.categoryId !== teamId)] : members;
const initialsOf = (name: string) => name.split(" ").map((part) => part[0]).slice(0, 2).join("").toUpperCase();
const PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;
const titleCase = (s: string) => s[0] + s.slice(1).toLowerCase();
const emptyQuick = { fullName: "", phone: "", email: "", source: "Walk-in", priority: "NORMAL", assignedUserId: "", teamCategoryId: "", enquiryMessage: "", productId: "" };

function ago(iso: string, now = Date.now()) {
  const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (m < 60) return `${m || 1}m`;
  const h = Math.round(m / 60); if (h < 48) return `${h}h`;
  const d = Math.round(h / 24); return d < 60 ? `${d}d` : `${Math.round(d / 30)}mo`;
}
function span(from: string, to: string) { return ago(from, new Date(to).getTime()); }

export default function LeadsPage() {
  const orgId = useOrganisationId();
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [pipelineId, setPipelineId] = useState("");
  const [leads, setLeads] = useState<Lead[] | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [teamFilter, setTeamFilter] = useState("");
  const [search, setSearch] = useState("");
  const [fieldDefs, setFieldDefs] = useState<FieldDef[]>([]);
  const [view, setView] = useState<"board" | "list">("board");
  const [panel, setPanel] = useState<"" | "quick" | "existing">("");
  const [openId, setOpenId] = useState("");
  const [losing, setLosing] = useState<{ lead: Lead; stage: Stage } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dragId, setDragId] = useState("");
  const [scores, setScores] = useState<Record<string, Score>>({});

  useEffect(() => { try { const v = localStorage.getItem("zyva_leads_view"); if (v === "list" || v === "board") setView(v); } catch {} }, []);
  // Opened from a team's card on the Team page: start filtered to that team.
  useEffect(() => { const team = new URLSearchParams(window.location.search).get("team"); if (team) setTeamFilter(team); }, []);
  const pipeline = pipelines.find((p) => p.id === pipelineId) ?? pipelines[0];
  const stages = useMemo(() => [...(pipeline?.stages ?? [])].sort((a, b) => a.position - b.position), [pipeline]);

  const loadSetup = useCallback(async () => {
    if (!orgId) return;
    try {
      const [p, s, m, f, c, k] = await Promise.all([
        api<Pipeline[]>(`/organisations/${orgId}/pipelines`), api<Source[]>(`/organisations/${orgId}/lead-sources`),
        api<TeamOverview>(`/organisations/${orgId}/team`), api<FieldDef[]>(`/organisations/${orgId}/custom-fields?entity=LEAD`),
        api<Page<Customer>>(`/organisations/${orgId}/customers?limit=100`),
        api<{ products?: Product[] }>(`/organisations/${orgId}/knowledge`).catch(() => ({ products: [] as Product[] })),
      ]);
      setPipelines(p); setSources(s); setFieldDefs(f); setCustomers(c.data); setProducts(k.products ?? []);
      setMembers(m.members.filter((x) => x.status === "ACTIVE").map((x) => ({ user: { id: x.userId, fullName: x.fullName }, categoryId: x.category?.id ?? null })));
      setCategories(m.categories);
      setPipelineId((prev) => prev && p.some((x) => x.id === prev) ? prev : (p.find((x) => x.isDefault) ?? p[0])?.id ?? "");
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load"); }
  }, [orgId]);
  useEffect(() => { void loadSetup(); }, [loadSetup]);

  const loadLeads = useCallback(async () => {
    if (!orgId || !pipeline) return;
    try {
      const [page, s] = await Promise.all([
        api<Page<Lead>>(`/organisations/${orgId}/leads?limit=200&pipelineId=${pipeline.id}${teamFilter ? `&teamCategoryId=${teamFilter}` : ""}`),
        api<Record<string, Score>>(`/organisations/${orgId}/reports/lead-scores?pipelineId=${pipeline.id}`).catch(() => ({})),
      ]);
      setLeads(page.data); setScores(s);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load leads"); setLeads([]); }
  }, [orgId, pipeline, teamFilter]);
  useEffect(() => { void loadLeads(); }, [loadLeads]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return leads ?? [];
    return (leads ?? []).filter((l) => [l.customer.fullName, l.customer.phone, l.source, l.product?.name, l.enquiryMessage].some((v) => v?.toLowerCase().includes(q)));
  }, [leads, search]);
  // Group leads by stage once per render: O(leads) with a Map, instead of filtering per column.
  const byStage = useMemo(() => {
    const map = new Map<string, Lead[]>(stages.map((s) => [s.id, []]));
    for (const lead of visible) map.get(lead.stage.id)?.push(lead);
    return map;
  }, [visible, stages]);
  const openLead = (leads ?? []).find((l) => l.id === openId) ?? null;

  async function patch(leadId: string, body: Record<string, unknown>) {
    await api(`/organisations/${orgId}/leads/${leadId}`, { method: "PATCH", body: JSON.stringify(body) });
    await loadLeads();
  }

  /** Moving to a lost stage asks why first; every other move is immediate. */
  async function move(leadId: string, stageId: string, extra: Record<string, unknown> = {}) {
    setError("");
    const lead = (leads ?? []).find((l) => l.id === leadId);
    const target = stages.find((s) => s.id === stageId);
    if (!lead || !target || lead.stage.id === stageId) return;
    if (target.outcome === "LOST" && !("lostReasonCode" in extra)) { setLosing({ lead, stage: target }); return; }
    const before = leads;
    setLeads((all) => (all ?? []).map((l) => l.id === leadId ? { ...l, stage: target } : l)); // optimistic
    try { await patch(leadId, { stageId, ...extra }); }
    catch (e) { setLeads(before); setError(e instanceof Error ? e.message : "Unable to move lead"); }
  }

  const onDrop = (stageId: string) => (e: DragEvent) => { e.preventDefault(); const id = dragId || e.dataTransfer.getData("text/plain"); setDragId(""); if (id) void move(id, stageId); };
  const setViewSaved = (v: "board" | "list") => { setView(v); try { localStorage.setItem("zyva_leads_view", v); } catch {} };
  const total = leads?.length ?? 0;

  return <AppShell section="Leads">
    <div className="page-head">
      <div><h1>Leads</h1><p>Every enquiry from first contact to outcome. Drag a card to move it, or open it for the details.</p></div>
      <div className="form-actions" style={{ margin: 0 }}>
        <button className="button secondary" onClick={() => setPanel("existing")}><Plus size={15} /> Lead for a customer</button>
        <button className="button" onClick={() => setPanel("quick")}><PhoneCall size={15} /> New enquiry</button>
      </div>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
    {notice && <div className="form-message success" role="status" style={{ marginBottom: 16 }}>{notice}</div>}

    <div className="toolbar">
      <select aria-label="Pipeline" className="select-control" value={pipeline?.id ?? ""} onChange={(e) => setPipelineId(e.target.value)}>{pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}{p.isDefault ? " (default)" : ""}</option>)}</select>
      {categories.length > 0 && <select aria-label="Team" className="select-control" value={teamFilter} onChange={(e) => setTeamFilter(e.target.value)}><option value="">All teams</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}<option value="none">No team</option></select>}
      <input className="toolbar-search" type="search" aria-label="Filter leads" placeholder="Filter by name, phone, product" value={search} onChange={(e) => setSearch(e.target.value)} />
      <span className="toolbar-count">{search ? `${visible.length} of ${total}` : `${total} ${total === 1 ? "lead" : "leads"}`}</span>
      <span className="toolbar-spacer" />
      <Link href="/settings/pipelines" className="toolbar-link">Edit stages</Link>
      <div className="segmented" role="group" aria-label="View">
        <button type="button" aria-pressed={view === "board"} onClick={() => setViewSaved("board")}><Columns3 size={14} /> Board</button>
        <button type="button" aria-pressed={view === "list"} onClick={() => setViewSaved("list")}><List size={14} /> List</button>
      </div>
    </div>

    {leads === null ? <div className="kanban">{[0, 1, 2, 3].map((i) => <div key={i} className="kanban-col skeleton" aria-hidden />)}</div>
    : view === "board" ? <div className="kanban">{stages.map((stage) => {
      const items = byStage.get(stage.id) ?? [];
      return <section key={stage.id} className={`kanban-col outcome-${stage.outcome.toLowerCase()}`} onDragOver={(e) => e.preventDefault()} onDrop={onDrop(stage.id)} aria-label={stage.name}>
        <div className="kanban-head"><span className="kanban-stage"><span className="stage-dot" aria-hidden />{stage.name}</span><span className="kanban-count">{items.length}</span></div>
        {items.map((lead) => <LeadCard key={lead.id} lead={lead} score={scores[lead.id]} organisationId={orgId} stages={stages} dragging={dragId === lead.id}
          onOpen={() => setOpenId(lead.id)} onMove={(s) => void move(lead.id, s)} onDragStart={(e) => { setDragId(lead.id); e.dataTransfer.setData("text/plain", lead.id); }} onDragEnd={() => setDragId("")} />)}
        {!items.length && <div className="kanban-empty">{search ? "No matches" : "Drop leads here"}</div>}
      </section>;
    })}</div>
    : visible.length ? <div className="panel flush"><div className="table-wrap"><table className="lead-table"><thead><tr><th>Customer</th><th>Interested in</th><th>Source</th><th>Stage</th><th>Score</th><th>Owner</th><th>First contact</th><th>Created</th></tr></thead><tbody>{visible.map((lead) =>
      <tr key={lead.id} onClick={() => setOpenId(lead.id)} className="clickable">
        <td><div className="person-cell"><span className="mini-avatar">{initialsOf(lead.customer.fullName)}</span><span><span className="person-name">{lead.customer.fullName}</span><span className="person-meta" style={{ display: "block" }}>{lead.customer.phone || "—"}</span></span></div></td>
        <td>{lead.product?.name ?? <span className="muted">—</span>}</td>
        <td>{lead.source}</td>
        <td onClick={(e) => e.stopPropagation()}><select aria-label={`Stage for ${lead.customer.fullName}`} className="select-control compact" value={lead.stage.id} onChange={(e) => void move(lead.id, e.target.value)}>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></td>
        <td onClick={(e) => e.stopPropagation()}><ScoreBadge s={scores[lead.id]} name={lead.customer.fullName} organisationId={orgId} /></td>
        <td>{lead.assignedUser?.fullName || <span className="muted">Unassigned</span>}</td>
        <td><FirstContact lead={lead} /></td>
        <td className="muted">{new Date(lead.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</td>
      </tr>)}</tbody></table></div></div>
    : <div className="panel empty"><div className="empty-icon"><Target size={18} /></div><strong>{search ? "No leads match that filter" : "No leads in this pipeline yet"}</strong><p>{search ? "Try another name, phone or product." : "Use New enquiry to log a walk-in, call or message."}</p></div>}

    {panel === "quick" && <QuickPanel organisationId={orgId} pipeline={pipeline} sources={sources} products={products} members={members} categories={categories} fieldDefs={fieldDefs}
      onClose={() => setPanel("")} onSaved={async (msg) => { setPanel(""); setNotice(msg); await Promise.all([loadLeads(), loadSetup()]); }} />}
    {panel === "existing" && <ExistingPanel organisationId={orgId} stages={stages} customers={customers} sources={sources} products={products} members={members} categories={categories} fieldDefs={fieldDefs}
      onClose={() => setPanel("")} onSaved={async () => { setPanel(""); await loadLeads(); }} />}
    {openLead && <LeadPanel lead={openLead} score={scores[openLead.id]} organisationId={orgId} stages={stages} products={products} members={members} categories={categories}
      onClose={() => setOpenId("")} onMove={(s) => void move(openLead.id, s)} onSave={(body) => patch(openLead.id, body)} />}
    {losing && <LostPanel lead={losing.lead} stage={losing.stage} onClose={() => setLosing(null)}
      onConfirm={async (code, note) => { const { lead, stage } = losing; setLosing(null); await move(lead.id, stage.id, { lostReasonCode: code, ...(note ? { lostReason: note } : {}) }); }} />}
  </AppShell>;
}

function FirstContact({ lead }: { lead: Lead }) {
  if (lead.firstContactAt) return <span className="contact-time" title={new Date(lead.firstContactAt).toLocaleString("en-IN")}>{span(lead.createdAt, lead.firstContactAt)} after enquiry</span>;
  if (lead.status !== "OPEN") return <span className="muted">—</span>;
  return <span className="contact-time waiting">Waiting {ago(lead.createdAt)}</span>;
}

function LeadCard({ lead, score, organisationId, stages, dragging, onOpen, onMove, onDragStart, onDragEnd }: {
  lead: Lead; score?: Score; organisationId: string; stages: Stage[]; dragging: boolean;
  onOpen: () => void; onMove: (stageId: string) => void; onDragStart: (e: DragEvent) => void; onDragEnd: () => void;
}) {
  const urgent = lead.priority === "URGENT" || lead.priority === "HIGH";
  return <article className={`kanban-card ${dragging ? "dragging" : ""}`} draggable onDragStart={onDragStart} onDragEnd={onDragEnd}>
    <div className="kanban-title">
      <button type="button" className="person-name card-open" title={`Open ${lead.customer.fullName}`} onClick={onOpen}>{lead.customer.fullName}</button>
      <ScoreBadge s={score} name={lead.customer.fullName} organisationId={organisationId} />
    </div>
    <div className="person-meta">{lead.source} · {ago(lead.createdAt)} ago</div>
    {lead.enquiryMessage && <p className="card-enquiry" title={lead.enquiryMessage}>{lead.enquiryMessage}</p>}
    {(lead.product || lead.teamCategory || urgent) && <div className="kanban-tags">
      {urgent && <span className="badge amber">{lead.priority.toLowerCase()}</span>}
      {lead.product && <span className="product-chip"><Package size={11} />{lead.product.name}</span>}
      {lead.teamCategory && <span className={`category-chip ${lead.teamCategory.color}`}>{lead.teamCategory.name}</span>}
    </div>}
    <div className="kanban-meta">
      <span className="kanban-owner" title={lead.assignedUser?.fullName ?? "Unassigned"}><span className={`mini-avatar ${lead.assignedUser ? "" : "none"}`}>{lead.assignedUser ? initialsOf(lead.assignedUser.fullName) : "–"}</span><span>{lead.assignedUser?.fullName ?? "Unassigned"}</span></span>
      {lead.status === "OPEN" && !lead.firstContactAt && <span className="contact-time waiting" title="Not contacted yet"><Clock size={11} />{ago(lead.createdAt)}</span>}
      <select aria-label={`Move ${lead.customer.fullName}`} className="kanban-move" value={lead.stage.id} onChange={(e) => onMove(e.target.value)}>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
    </div>
  </article>;
}

function LeadPanel({ lead, score, organisationId, stages, products, members, categories, onClose, onMove, onSave }: {
  lead: Lead; score?: Score; organisationId: string; stages: Stage[]; products: Product[]; members: Member[]; categories: Category[];
  onClose: () => void; onMove: (stageId: string) => void; onSave: (body: Record<string, unknown>) => Promise<void>;
}) {
  const [message, setMessage] = useState(lead.enquiryMessage ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => { setMessage(lead.enquiryMessage ?? ""); }, [lead.id, lead.enquiryMessage]);
  async function save(body: Record<string, unknown>) {
    setBusy(true); setError(""); setSaved(false);
    try { await onSave(body); setSaved(true); } catch (e) { setError(e instanceof Error ? e.message : "Could not save"); } finally { setBusy(false); }
  }
  const detail = lead.sourceDetail;
  const campaign = detail?.utm?.campaign ?? (detail?.campaignId ? `Campaign ${detail.campaignId}` : null);

  return <SidePanel title={lead.customer.fullName} onClose={onClose}><div className="side-panel-body">
    <div className="lead-panel-head">
      <span className="mini-avatar large">{initialsOf(lead.customer.fullName)}</span>
      <div><span>{[lead.customer.phone, lead.customer.email].filter(Boolean).join(" · ") || "No contact details"}</span>
        <Link href={`/customers/view?id=${lead.customer.id}`} className="toolbar-link"><UserRound size={13} /> Customer profile</Link></div>
      <ScoreBadge s={score} name={lead.customer.fullName} organisationId={organisationId} />
    </div>
    {error && <div className="error-box" role="alert">{error}</div>}

    <dl className="lead-facts">
      <div><dt>Stage</dt><dd><select className="select-control compact" aria-label="Stage" value={lead.stage.id} onChange={(e) => onMove(e.target.value)}>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></dd></div>
      <div><dt>Source</dt><dd>{lead.source}{campaign ? <span className="muted"> · {campaign}</span> : null}</dd></div>
      <div><dt>Enquired</dt><dd>{new Date(lead.createdAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</dd></div>
      <div><dt>First contact</dt><dd><FirstContact lead={lead} /></dd></div>
      {lead.status === "LOST" && <div><dt>Lost because</dt><dd>{lead.lostReasonCode ? LOST_REASONS[lead.lostReasonCode] : "Not recorded"}{lead.lostReason ? <span className="muted"> · {lead.lostReason}</span> : null}</dd></div>}
      <div><dt>Owner</dt><dd><select className="select-control compact" aria-label="Owner" disabled={busy} value={lead.assignedUser?.id ?? lead.assignedUserId ?? ""} onChange={(e) => void save({ assignedUserId: e.target.value || null })}>
        <option value="">Unassigned</option>{members.map((m) => <option key={m.user.id} value={m.user.id}>{m.user.fullName}</option>)}</select></dd></div>
      {categories.length > 0 && <div><dt>Team</dt><dd><select className="select-control compact" aria-label="Team" disabled={busy} value={lead.teamCategory?.id ?? ""} onChange={(e) => void save({ teamCategoryId: e.target.value || null })}>
        <option value="">No team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></dd></div>}
      <div><dt>Priority</dt><dd><select className="select-control compact" aria-label="Priority" disabled={busy} value={lead.priority} onChange={(e) => void save({ priority: e.target.value })}>{PRIORITIES.map((p) => <option key={p} value={p}>{titleCase(p)}</option>)}</select></dd></div>
      <div><dt>Interested in</dt><dd>{products.length ? <select className="select-control compact" aria-label="Product of interest" disabled={busy} value={lead.product?.id ?? ""} onChange={(e) => void save({ productId: e.target.value || null })}>
        <option value="">Not set</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select> : <Link href="/settings/knowledge" className="toolbar-link">Add products in Company knowledge</Link>}</dd></div>
    </dl>

    <div className="field"><label htmlFor="lead-enquiry">What they asked for</label>
      <textarea id="lead-enquiry" rows={4} maxLength={2000} value={message} onChange={(e) => { setMessage(e.target.value); setSaved(false); }} placeholder="In their words: what they want, for when, and anything they mentioned about budget" />
      <div className="field-foot"><span className="form-hint">Don&apos;t record sensitive personal details such as health, finances or ID numbers.</span>
        {message !== (lead.enquiryMessage ?? "") ? <button type="button" className="button secondary compact" disabled={busy} onClick={() => void save({ enquiryMessage: message.trim() })}>{busy ? "Saving…" : "Save"}</button> : saved ? <span className="saved-note">Saved</span> : null}</div>
    </div>
  </div></SidePanel>;
}

function LostPanel({ lead, stage, onClose, onConfirm }: { lead: Lead; stage: Stage; onClose: () => void; onConfirm: (code: LostCode, note: string) => void | Promise<void> }) {
  const [code, setCode] = useState<LostCode | "">("");
  const [note, setNote] = useState("");
  return <SidePanel title={`Move to ${stage.name}`} onClose={onClose}>
    <form className="side-panel-body" onSubmit={(e) => { e.preventDefault(); if (code) void onConfirm(code, note.trim()); }}>
      <p className="muted" style={{ margin: 0 }}>Why didn&apos;t {lead.customer.fullName} go ahead? Reasons show in reports and help lead scores learn.</p>
      <div className="reason-grid" role="radiogroup" aria-label="Reason">
        {(Object.keys(LOST_REASONS) as LostCode[]).map((k) => <button type="button" role="radio" aria-checked={code === k} key={k} className={`reason-chip ${code === k ? "on" : ""}`} onClick={() => setCode(k)}>{LOST_REASONS[k]}</button>)}
      </div>
      <div className="field"><label htmlFor="lost-note">Note (optional)</label><input id="lost-note" maxLength={240} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Which competitor, what price, when to try again" /></div>
      <div className="form-actions"><button className="button" disabled={!code}>Move to {stage.name}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </SidePanel>;
}

type PanelProps = { organisationId: string; sources: Source[]; products: Product[]; members: Member[]; categories: Category[]; fieldDefs: FieldDef[]; onClose: () => void };

function QuickPanel({ organisationId, pipeline, sources, products, members, categories, fieldDefs, onClose, onSaved }: PanelProps & { pipeline?: Pipeline; onSaved: (msg: string) => Promise<void> }) {
  const [quick, setQuick] = useState(emptyQuick);
  const [fields, setFields] = useState<FieldValues>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      const result = await api<{ existingCustomer: boolean; customer: Customer }>(`/organisations/${organisationId}/leads/quick`, { method: "POST", body: JSON.stringify({
        ...quick, phone: quick.phone || undefined, email: quick.email || undefined, assignedUserId: quick.assignedUserId || undefined, teamCategoryId: quick.teamCategoryId || undefined,
        enquiryMessage: quick.enquiryMessage.trim() || undefined, productId: quick.productId || undefined, pipelineId: pipeline?.id, customFields: fields,
      }) });
      await onSaved(result.existingCustomer ? `${result.customer.fullName} was already a customer, so the new lead was added to their record.` : `Lead created for ${result.customer.fullName}.`);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to save"); } finally { setBusy(false); }
  }
  return <SidePanel title="New enquiry" onClose={onClose}><form className="side-panel-body" onSubmit={submit}>
    <p className="muted" style={{ margin: 0 }}>For walk-ins, calls and messages. A matching phone or email adds the lead to the existing customer.</p>
    {error && <div className="error-box" role="alert">{error}</div>}
    <div className="field"><label htmlFor="q-name">Name</label><input id="q-name" required value={quick.fullName} onChange={(e) => setQuick({ ...quick, fullName: e.target.value })} /></div>
    <div className="field-row">
      <div className="field"><label htmlFor="q-phone">Phone</label><input id="q-phone" type="tel" value={quick.phone} onChange={(e) => setQuick({ ...quick, phone: e.target.value })} /></div>
      <div className="field"><label htmlFor="q-email">Email</label><input id="q-email" type="email" value={quick.email} onChange={(e) => setQuick({ ...quick, email: e.target.value })} /></div>
    </div>
    <div className="field"><label htmlFor="q-enquiry">What are they asking for?</label><textarea id="q-enquiry" rows={3} maxLength={2000} value={quick.enquiryMessage} onChange={(e) => setQuick({ ...quick, enquiryMessage: e.target.value })} placeholder="In their words: what they want, and when" />
      <span className="form-hint">Don&apos;t record sensitive personal details such as health, finances or ID numbers.</span></div>
    <div className="field-row">
      {products.length > 0 && <div className="field"><label htmlFor="q-product">Interested in</label><select id="q-product" className="select-control" value={quick.productId} onChange={(e) => setQuick({ ...quick, productId: e.target.value })}><option value="">Not sure yet</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>}
      <div className="field"><label htmlFor="q-source">Source</label><select id="q-source" className="select-control" value={quick.source} onChange={(e) => setQuick({ ...quick, source: e.target.value })}>{sources.map((s) => <option key={s.id}>{s.name}</option>)}</select></div>
    </div>
    <div className="field-row">
      {categories.length > 0 && <div className="field"><label htmlFor="q-team">Team</label><select id="q-team" className="select-control" value={quick.teamCategoryId} onChange={(e) => setQuick({ ...quick, teamCategoryId: e.target.value })}><option value="">No team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>}
      <div className="field"><label htmlFor="q-owner">Owner</label><select id="q-owner" className="select-control" value={quick.assignedUserId} onChange={(e) => setQuick({ ...quick, assignedUserId: e.target.value })}><option value="">Unassigned</option>{ownerOptions(members, quick.teamCategoryId).map((m) => <option key={m.user.id} value={m.user.id}>{m.user.fullName}{quick.teamCategoryId && m.categoryId !== quick.teamCategoryId ? " (other team)" : ""}</option>)}</select></div>
    </div>
    <div className="field"><label htmlFor="q-priority">Priority</label><select id="q-priority" className="select-control" value={quick.priority} onChange={(e) => setQuick({ ...quick, priority: e.target.value })}>{PRIORITIES.map((p) => <option key={p} value={p}>{titleCase(p)}</option>)}</select></div>
    <CustomFieldInputs defs={fieldDefs} values={fields} onChange={setFields} />
    <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : `Add to ${pipeline?.name ?? "pipeline"}`}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
  </form></SidePanel>;
}

function ExistingPanel({ organisationId, stages, customers, sources, products, members, categories, fieldDefs, onClose, onSaved }: PanelProps & { stages: Stage[]; customers: Customer[]; onSaved: () => Promise<void> }) {
  const [form, setForm] = useState({ customerId: customers[0]?.id ?? "", stageId: stages.find((s) => s.outcome === "OPEN")?.id ?? "", source: "Manual entry", priority: "NORMAL", teamCategoryId: "", assignedUserId: "", enquiryMessage: "", productId: "" });
  const [fields, setFields] = useState<FieldValues>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      await api(`/organisations/${organisationId}/leads`, { method: "POST", body: JSON.stringify({ ...form, teamCategoryId: form.teamCategoryId || undefined, assignedUserId: form.assignedUserId || undefined,
        enquiryMessage: form.enquiryMessage.trim() || undefined, productId: form.productId || undefined, customFields: fields }) });
      await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to create lead"); } finally { setBusy(false); }
  }
  return <SidePanel title="Lead for an existing customer" onClose={onClose}>
    {customers.length ? <form className="side-panel-body" onSubmit={submit}>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="field"><label htmlFor="lead-customer">Customer</label><select id="lead-customer" className="select-control" value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })}>{customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}{c.phone ? ` · ${c.phone}` : ""}</option>)}</select></div>
      <div className="field-row">
        <div className="field"><label htmlFor="lead-stage">Stage</label><select id="lead-stage" className="select-control" value={form.stageId} onChange={(e) => setForm({ ...form, stageId: e.target.value })}>{stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>
        <div className="field"><label htmlFor="lead-source">Source</label><select id="lead-source" className="select-control" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>{sources.map((s) => <option key={s.id}>{s.name}</option>)}</select></div>
      </div>
      <div className="field"><label htmlFor="lead-enquiry-new">What are they asking for?</label><textarea id="lead-enquiry-new" rows={3} maxLength={2000} value={form.enquiryMessage} onChange={(e) => setForm({ ...form, enquiryMessage: e.target.value })} /></div>
      <div className="field-row">
        {products.length > 0 && <div className="field"><label htmlFor="lead-product">Interested in</label><select id="lead-product" className="select-control" value={form.productId} onChange={(e) => setForm({ ...form, productId: e.target.value })}><option value="">Not sure yet</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>}
        <div className="field"><label htmlFor="lead-priority">Priority</label><select id="lead-priority" className="select-control" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>{PRIORITIES.map((p) => <option key={p} value={p}>{titleCase(p)}</option>)}</select></div>
      </div>
      <div className="field-row">
        {categories.length > 0 && <div className="field"><label htmlFor="lead-team">Team</label><select id="lead-team" className="select-control" value={form.teamCategoryId} onChange={(e) => setForm({ ...form, teamCategoryId: e.target.value })}><option value="">No team</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>}
        <div className="field"><label htmlFor="lead-owner">Owner</label><select id="lead-owner" className="select-control" value={form.assignedUserId} onChange={(e) => setForm({ ...form, assignedUserId: e.target.value })}><option value="">Unassigned</option>{ownerOptions(members, form.teamCategoryId).map((m) => <option key={m.user.id} value={m.user.id}>{m.user.fullName}{form.teamCategoryId && m.categoryId !== form.teamCategoryId ? " (other team)" : ""}</option>)}</select></div>
      </div>
      <CustomFieldInputs defs={fieldDefs} values={fields} onChange={setFields} />
      <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Create lead"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form> : <div className="side-panel-body"><div className="empty"><strong>Add a customer first</strong><p>Or use New enquiry, which creates the customer for you.</p></div></div>}
  </SidePanel>;
}
