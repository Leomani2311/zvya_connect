"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Megaphone, Send } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Template = { id: string; name: string; channel: string; purpose: string };
type Source = { id: string; name: string };
type Campaign = { id: string; name: string; channel: string; status: "DRAFT" | "SENDING" | "SENT" | "FAILED"; total: number; sent: number; failed: number; blocked: number; startedAt: string | null; template: { name: string } };
type Preview = { matched: number; eligible: number; skipped: Array<{ reason: string; count: number }>; capped: boolean };

export default function CampaignsPage() {
  const orgId = useOrganisationId();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [form, setForm] = useState({ name: "", templateId: "", sources: [] as string[], statuses: [] as string[] });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/organisations/${orgId}`;

  const load = useCallback(async () => {
    if (!orgId) return;
    const [t, s, c] = await Promise.all([api<Template[]>(`/organisations/${orgId}/messaging/templates?sendable=true`), api<Source[]>(`/organisations/${orgId}/lead-sources`), api<Campaign[]>(`/organisations/${orgId}/campaigns`)]);
    setTemplates(t); setSources(s); setCampaigns(c); setForm((f) => ({ ...f, templateId: f.templateId || t[0]?.id || "" }));
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  // While a campaign is sending, refresh progress every 3 seconds.
  useEffect(() => {
    if (!campaigns.some((c) => c.status === "SENDING")) return;
    const t = setInterval(() => { void api<Campaign[]>(`${base}/campaigns`).then(setCampaigns).catch(() => undefined); }, 3000);
    return () => clearInterval(t);
  }, [campaigns, base]);

  const audience = { ...(form.sources.length ? { sources: form.sources } : {}), ...(form.statuses.length ? { statuses: form.statuses } : {}) };
  async function check() {
    setBusy(true); setError("");
    try { setPreview(await api<Preview>(`${base}/campaigns/preview`, { method: "POST", body: JSON.stringify({ templateId: form.templateId, audience }) })); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to preview"); } finally { setBusy(false); }
  }
  async function start(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { await api(`${base}/campaigns`, { method: "POST", body: JSON.stringify({ name: form.name, templateId: form.templateId, audience }) }); setPreview(null); setForm({ ...form, name: "" }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to start"); } finally { setBusy(false); }
  }
  const toggle = (list: string[], v: string) => list.includes(v) ? list.filter((x) => x !== v) : [...list, v];

  return <AppShell section="Campaigns">
    <div className="page-head"><div><div className="eyebrow">Marketing</div><h1>Campaigns</h1><p className="subhead">Send a template to a group of customers. Everyone is checked against their consent first; people who have not opted in, or who opted out, are skipped automatically.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {!templates.length ? <div className="panel"><div className="empty"><div className="empty-icon"><Megaphone size={17} /></div><strong>Add a template first</strong><p>Set up a channel in <Link className="customer-link" href="/settings/messaging">Messaging</Link> and publish a WhatsApp, email or SMS template in <Link className="customer-link" href="/settings/templates">Templates</Link>.</p></div></div> :
    <form className="panel" style={{ marginBottom: 16 }} onSubmit={start}>
      <div className="form-grid">
        <div className="field"><label htmlFor="c-name">Campaign name</label><input id="c-name" required maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. December check-up camp" /></div>
        <div className="field"><label htmlFor="c-tpl">Template</label><select id="c-tpl" className="select-control" value={form.templateId} onChange={(e) => { setForm({ ...form, templateId: e.target.value }); setPreview(null); }}>{templates.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.channel.toLowerCase()} · {t.purpose.toLowerCase()}</option>)}</select></div>
      </div>
      <div className="field"><span>Customers from these sources (empty = all)</span><div className="check-grid">{sources.map((s) => <label key={s.id}><input type="checkbox" checked={form.sources.includes(s.name)} onChange={() => { setForm({ ...form, sources: toggle(form.sources, s.name) }); setPreview(null); }} /> {s.name}</label>)}</div></div>
      <div className="field"><span>Customer status (empty = all)</span><div className="check-grid">{["PROSPECT", "ACTIVE", "INACTIVE"].map((s) => <label key={s}><input type="checkbox" checked={form.statuses.includes(s)} onChange={() => { setForm({ ...form, statuses: toggle(form.statuses, s) }); setPreview(null); }} /> {s.toLowerCase()}</label>)}</div></div>
      {preview && <div className="form-message success" style={{ marginTop: 6 }}><b>{preview.eligible}</b> of {preview.matched} matching customers can receive this.{preview.skipped.map((s) => <div key={s.reason}>Skipped {s.count}: {s.reason}</div>)}{preview.capped && <div>Only the first 5,000 customers are included.</div>}</div>}
      <div className="form-actions" style={{ marginTop: 10 }}>
        <button type="button" className="button secondary" disabled={busy || !form.templateId} onClick={() => void check()}>Check audience</button>
        <button className="button" disabled={busy || !preview || !preview.eligible}><Send size={14} /> Send to {preview?.eligible ?? "…"}</button>
      </div>
    </form>}
    <section className="panel"><div className="panel-title" style={{ marginBottom: 10 }}>History</div>
      {campaigns.length ? <div className="table-wrap"><table><thead><tr><th>Campaign</th><th>Template</th><th>Status</th><th>Sent</th><th>Skipped (consent)</th><th>Failed</th><th>Started</th></tr></thead><tbody>
        {campaigns.map((c) => <tr key={c.id}><td>{c.name}</td><td>{c.template.name}</td><td><span className={`badge ${c.status === "SENT" ? "green" : c.status === "FAILED" ? "amber" : ""}`}>{c.status === "SENDING" ? `sending ${c.sent + c.failed + c.blocked}/${c.total}` : c.status.toLowerCase()}</span></td><td>{c.sent}</td><td>{c.blocked}</td><td>{c.failed}</td><td>{c.startedAt ? new Date(c.startedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—"}</td></tr>)}
      </tbody></table></div> : <p className="muted">No campaigns sent yet.</p>}
    </section>
  </AppShell>;
}
