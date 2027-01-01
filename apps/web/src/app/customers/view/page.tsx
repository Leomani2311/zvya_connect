"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { ArrowLeft, Check, ShieldCheck } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CustomFieldValues, type FieldDef, type FieldValues } from "@/components/custom-fields";
import { CustomerMessages } from "@/components/customer-messages";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Consent = { id: string; channel: string; purpose: string; action: "GRANTED" | "WITHDRAWN"; source: string; evidenceRef: string | null; occurredAt: string };
type Customer = { id: string; fullName: string; phone: string | null; email: string | null; city: string | null; companyName: string | null; source: string | null; status: string; createdAt: string; customFields: FieldValues | null; consents: Consent[]; leads: Array<{ id: string; status: string; source: string; createdAt: string }>; tasks: Array<{ id: string; title: string; dueAt: string; status: string }> };

export default function CustomerDetailPage() {
  // Static export: one page for every customer, with the id in the query string (/customers/view?id=…).
  const [customerId, setCustomerId] = useState("");
  useEffect(() => setCustomerId(new URLSearchParams(window.location.search).get("id") ?? ""), []);
  const organisationId = useOrganisationId();
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [fieldDefs, setFieldDefs] = useState<FieldDef[]>([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ channel: "WHATSAPP", action: "GRANTED", source: "Written opt-in", evidenceRef: "" });
  const load = useCallback(async () => {
    if (!organisationId || !customerId) return;
    try { setError(""); const [c, f] = await Promise.all([api<Customer>(`/organisations/${organisationId}/customers/${encodeURIComponent(customerId)}`), api<FieldDef[]>(`/organisations/${organisationId}/custom-fields?entity=CUSTOMER`)]); setCustomer(c); setFieldDefs(f); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load customer"); }
  }, [organisationId, customerId]);
  useEffect(() => { void load(); }, [load]);

  async function recordConsent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError("");
    try {
      await api(`/organisations/${organisationId}/customers/${encodeURIComponent(customerId)}/consents`, { method: "POST", body: JSON.stringify({ ...form, purpose: "Marketing messages", occurredAt: new Date().toISOString(), evidenceRef: form.evidenceRef || undefined }) });
      setForm({ ...form, action: "WITHDRAWN", evidenceRef: "" }); await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to record consent"); }
    finally { setSaving(false); }
  }

  const latestByChannel = new Map<string, Consent>();
  for (const event of [...(customer?.consents ?? [])].sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime())) {
    if (!latestByChannel.has(event.channel)) latestByChannel.set(event.channel, event);
  }

  return <AppShell section="Customers">
    <div className="page-head"><div><Link href="/customers" style={{ color: "var(--muted)", textDecoration: "none", fontSize: 11 }}><ArrowLeft size={13} style={{ verticalAlign: "middle", marginRight: 5 }} />Customers</Link><div className="eyebrow" style={{ marginTop: 16 }}>Customer profile</div><h1>{customer?.fullName ?? "Customer"}</h1><p className="subhead">Contact and enquiry information only. Do not record clinical details.</p></div><span className="badge green">{customer?.status.toLowerCase() ?? "loading"}</span></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {customer && <div className="profile-grid">
      <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
        <section className="panel"><div className="panel-heading"><div><div className="panel-title">Contact details</div><div className="panel-description">Customer relationship information</div></div></div><div className="profile-data">
          <ProfileItem label="Phone" value={customer.phone || "Not provided"} /><ProfileItem label="Email" value={customer.email || "Not provided"} /><ProfileItem label="City" value={customer.city || "Not provided"} /><CompanyItem organisationId={organisationId} customerId={customer.id} value={customer.companyName} onSaved={(companyName) => setCustomer({ ...customer, companyName })} /><ProfileItem label="Source" value={customer.source || "Not recorded"} /><ProfileItem label="Added" value={new Date(customer.createdAt).toLocaleDateString("en-IN", { dateStyle: "medium" })} /><CustomFieldValues defs={fieldDefs} values={customer.customFields} />
        </div></section>
        <section className="panel"><div className="panel-heading"><div><div className="panel-title">Leads and follow-ups</div><div className="panel-description">Open relationship work linked to this contact</div></div></div>
          {customer.leads.length || customer.tasks.length ? <div className="activity-list">{customer.leads.map((lead) => <div className="activity-item" key={lead.id}><div className="activity-icon"><Check size={14} /></div><div><div className="activity-text">Lead from {lead.source} · {lead.status.toLowerCase()}</div><div className="activity-time">Added {new Date(lead.createdAt).toLocaleDateString("en-IN", { dateStyle: "medium" })}</div></div></div>)}{customer.tasks.map((task) => <div className="activity-item" key={task.id}><div className="activity-icon"><Check size={14} /></div><div><div className="activity-text">{task.title}</div><div className="activity-time">Due {new Date(task.dueAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div></div></div>)}</div> : <div className="empty"><p>No leads or open follow-ups linked yet.</p></div>}
        </section>
      </div>
      <div style={{ display: "grid", gap: 16, alignContent: "start" }}>
        <section className="panel"><div className="panel-heading"><div><div className="panel-title">Marketing consent</div><div className="panel-description">Only record permission that was actually obtained.</div></div><ShieldCheck size={17} color="var(--brand-blue)" /></div>
          {[...latestByChannel.values()].map((event) => <div className="consent-row" key={event.channel}><div><div className="task-title">{event.channel.toLowerCase()} · marketing</div><div className="task-meta">{event.action.toLowerCase()} · {event.source} · {new Date(event.occurredAt).toLocaleDateString("en-IN", { dateStyle: "medium" })}</div></div><span className={`badge ${event.action === "GRANTED" ? "green" : "amber"}`}>{event.action === "GRANTED" ? "eligible" : "withdrawn"}</span></div>)}
          {!latestByChannel.size && <div className="empty" style={{ padding: "18px 10px" }}><p>No marketing permission has been recorded.</p></div>}
          <form onSubmit={recordConsent} style={{ marginTop: 13, borderTop: "1px solid var(--line-soft)", paddingTop: 14 }}>
            <div className="field"><label htmlFor="consent-channel">Channel</label><select id="consent-channel" className="select-control" value={form.channel} onChange={(e) => setForm({ ...form, channel: e.target.value })}>{["WHATSAPP", "EMAIL", "SMS", "PHONE"].map((item) => <option key={item}>{item}</option>)}</select></div>
            <div className="field"><label htmlFor="consent-action">Record permission event</label><select id="consent-action" className="select-control" value={form.action} onChange={(e) => setForm({ ...form, action: e.target.value })}><option value="GRANTED">Permission granted</option><option value="WITHDRAWN">Permission withdrawn</option></select></div>
            <div className="field"><label htmlFor="consent-source">Evidence source</label><select id="consent-source" className="select-control" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>{["Written opt-in", "Website form", "Verbal opt-in", "Imported evidence", "Customer request"].map((item) => <option key={item}>{item}</option>)}</select></div>
            <div className="field"><label htmlFor="consent-evidence">Evidence reference (optional)</label><input id="consent-evidence" maxLength={500} value={form.evidenceRef} onChange={(e) => setForm({ ...form, evidenceRef: e.target.value })} placeholder="Internal reference, no sensitive content" /></div>
            <button className="button wide" disabled={saving}>{saving ? "Recording…" : "Record consent event"}</button>
          </form>
        </section>
        <CustomerMessages organisationId={organisationId} customerId={customer.id} />
        {customer.consents.length > 0 && <section className="panel"><div className="panel-title">Consent history</div>{customer.consents.map((event) => <div className="consent-row" key={event.id}><div><div className="task-title">{event.action.toLowerCase()} · {event.channel.toLowerCase()}</div><div className="task-meta">{event.purpose} · {event.source} · {new Date(event.occurredAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div></div></div>)}</section>}
      </div>
    </div>}
  </AppShell>;
}

function ProfileItem({ label, value }: { label: string; value: string }) { return <div><div className="profile-label">{label}</div><div className="profile-value">{value}</div></div>; }

/** The customer's company ({{company_name}} in templates), edited in place. */
function CompanyItem({ organisationId, customerId, value, onSaved }: { organisationId: string; customerId: string; value: string | null; onSaved: (v: string | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value ?? "");
  const [error, setError] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault(); setError("");
    try {
      await api(`/organisations/${organisationId}/customers/${customerId}`, { method: "PATCH", body: JSON.stringify({ companyName: text.trim() || null }) });
      onSaved(text.trim() || null); setEditing(false);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save"); }
  }
  if (!editing) return <div><div className="profile-label">Company</div><div className="profile-value">{value || "Not provided"} <button type="button" className="inline-edit" onClick={() => { setText(value ?? ""); setEditing(true); }}>Edit</button></div></div>;
  return <form onSubmit={save}><div className="profile-label">Company</div>
    <span className="inline-form"><input aria-label="Company" maxLength={200} value={text} autoFocus onChange={(e) => setText(e.target.value)} /><button className="chip-button">Save</button><button type="button" className="chip-button" onClick={() => setEditing(false)}>Cancel</button></span>
    {error && <small className="error-text">{error}</small>}</form>;
}
