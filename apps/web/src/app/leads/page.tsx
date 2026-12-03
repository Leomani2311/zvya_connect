"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Plus, Target } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Stage = { id: string; name: string; position: number };
type Customer = { id: string; fullName: string; phone: string | null };
type Lead = { id: string; status: string; priority: string; source: string; createdAt: string; customer: Customer; stage: Stage; assignedUser: { fullName: string } | null };
type Page<T> = { data: T[]; nextCursor: string | null };

export default function LeadsPage() {
  const orgId = useOrganisationId();
  const [leads, setLeads] = useState<Lead[]>([]);
  const [stages, setStages] = useState<Stage[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ customerId: "", stageId: "", source: "Manual entry", priority: "NORMAL" });
  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      const [leadPage, stageList, customerPage] = await Promise.all([
        api<Page<Lead>>(`/organisations/${orgId}/leads?limit=100`),
        api<Stage[]>(`/organisations/${orgId}/stages`),
        api<Page<Customer>>(`/organisations/${orgId}/customers?limit=100`),
      ]);
      setLeads(leadPage.data); setStages(stageList); setCustomers(customerPage.data);
      setForm((previous) => ({ ...previous, stageId: previous.stageId || stageList[0]?.id || "", customerId: previous.customerId || customerPage.data[0]?.id || "" }));
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load leads"); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError("");
    try { await api(`/organisations/${orgId}/leads`, { method: "POST", body: JSON.stringify(form) }); setShowForm(false); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to create lead"); }
    finally { setBusy(false); }
  }
  async function move(leadId: string, stageId: string) {
    setError("");
    try { await api(`/organisations/${orgId}/leads/${leadId}`, { method: "PATCH", body: JSON.stringify({ stageId }) }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to update lead"); }
  }

  return <AppShell section="Leads">
    <div className="page-head"><div><div className="eyebrow">Enquiry pipeline</div><h1>Leads</h1><p className="subhead">Track each enquiry from first contact through follow-up and outcome.</p></div><button className="button" onClick={() => setShowForm((value) => !value)}><Plus size={15} /> Add lead</button></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {showForm && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title" style={{ marginBottom: 15 }}>New lead</div>{customers.length ? <form className="form-grid" onSubmit={create}>
      <div className="field"><label htmlFor="lead-customer">Customer</label><select id="lead-customer" className="select-control" value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })}>{customers.map((item) => <option key={item.id} value={item.id}>{item.fullName}{item.phone ? ` · ${item.phone}` : ""}</option>)}</select></div>
      <div className="field"><label htmlFor="lead-stage">Pipeline stage</label><select id="lead-stage" className="select-control" value={form.stageId} onChange={(e) => setForm({ ...form, stageId: e.target.value })}>{stages.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
      <div className="field"><label htmlFor="lead-source">Source</label><select id="lead-source" className="select-control" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>{["Manual entry", "WhatsApp", "Instagram", "Facebook Lead Ads", "Website", "Google Ads", "Referral", "API integration"].map((item) => <option key={item}>{item}</option>)}</select></div>
      <div className="field"><label htmlFor="lead-priority">Priority</label><select id="lead-priority" className="select-control" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>{["LOW", "NORMAL", "HIGH", "URGENT"].map((item) => <option key={item} value={item}>{item[0] + item.slice(1).toLowerCase()}</option>)}</select></div>
      <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Create lead"}</button><button type="button" className="button secondary" onClick={() => setShowForm(false)}>Cancel</button></div>
    </form> : <div className="empty"><strong>Add a customer first</strong><p>Every lead is linked to a customer contact. Add one in Customers, then return here.</p></div>}</div>}
    <div className="panel"><div className="panel-heading"><div><div className="panel-title">Pipeline</div><div className="panel-description">Move a lead to update its current stage.</div></div><span className="badge">{leads.length} leads</span></div>
      {leads.length ? <div className="table-wrap"><table><thead><tr><th>Customer</th><th>Source</th><th>Stage</th><th>Priority</th><th>Owner</th><th>Created</th></tr></thead><tbody>{leads.map((lead) => <tr key={lead.id}><td><div className="person-cell"><span className="person-dot"><Target size={13} /></span><span><span className="person-name">{lead.customer.fullName}</span><span className="person-meta" style={{ display: "block" }}>{lead.customer.phone || "—"}</span></span></div></td><td>{lead.source}</td><td><select aria-label={`Stage for ${lead.customer.fullName}`} className="select-control" value={lead.stage.id} onChange={(e) => void move(lead.id, e.target.value)}>{stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}</select></td><td><span className={`badge ${lead.priority === "URGENT" || lead.priority === "HIGH" ? "amber" : ""}`}>{lead.priority.toLowerCase()}</span></td><td>{lead.assignedUser?.fullName || "Unassigned"}</td><td>{new Date(lead.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</td></tr>)}</tbody></table></div> : <div className="empty"><div className="empty-icon"><Target size={17} /></div><strong>Your pipeline is ready</strong><p>Create a lead for an enquiry and assign a stage to keep its next step visible.</p><button className="button secondary" onClick={() => setShowForm(true)}>Add your first lead</button></div>}
    </div>
  </AppShell>;
}
