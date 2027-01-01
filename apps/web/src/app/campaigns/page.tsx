"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Check, Mail, Megaphone, MessageSquare, Plus, Send, Users } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { BrandIcon } from "@/components/brand-icons";
import { SidePanel } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Template = { id: string; name: string; channel: string; purpose: string };
type Source = { id: string; name: string };
type Status = "DRAFT" | "SENDING" | "SENT" | "FAILED";
type Campaign = { id: string; name: string; channel: string; status: Status; total: number; sent: number; failed: number; blocked: number; startedAt: string | null; template: { name: string } };
type Preview = { matched: number; eligible: number; skipped: Array<{ reason: string; count: number }>; capped: boolean };
type Filter = "all" | "SENDING" | "SENT" | "FAILED";

const STATUS: Record<Status, [string, string]> = { DRAFT: ["Draft", "grey"], SENDING: ["Sending", ""], SENT: ["Sent", "green"], FAILED: ["Failed", "amber"] };
const CUSTOMER_STATUS = [["PROSPECT", "Prospects"], ["ACTIVE", "Active"], ["INACTIVE", "Inactive"]] as const;
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

function ChannelMark({ channel, size = 16 }: { channel: string; size?: number }) {
  if (channel === "WHATSAPP") return <BrandIcon brand="WhatsApp" size={size} />;
  return channel === "EMAIL" ? <Mail size={size} /> : <MessageSquare size={size} />;
}
const channelName = (c: string) => (c === "WHATSAPP" ? "WhatsApp" : c === "EMAIL" ? "Email" : c === "SMS" ? "SMS" : c.toLowerCase());

export default function CampaignsPage() {
  const orgId = useOrganisationId();
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [composing, setComposing] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState("");
  const base = `/organisations/${orgId}`;

  const load = useCallback(async () => {
    if (!orgId) return;
    const [t, s, c] = await Promise.all([api<Template[]>(`/organisations/${orgId}/messaging/templates?sendable=true`), api<Source[]>(`/organisations/${orgId}/lead-sources`), api<Campaign[]>(`/organisations/${orgId}/campaigns`)]);
    setTemplates(t); setSources(s); setCampaigns(c);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => { setError(e.message); setTemplates([]); }); }, [load]);
  // While a campaign is sending, refresh progress every 3 seconds.
  useEffect(() => {
    if (!campaigns.some((c) => c.status === "SENDING")) return;
    const t = setInterval(() => { void api<Campaign[]>(`${base}/campaigns`).then(setCampaigns).catch(() => undefined); }, 3000);
    return () => clearInterval(t);
  }, [campaigns, base]);

  const totals = useMemo(() => {
    const done = campaigns.filter((c) => c.status !== "DRAFT");
    const sent = done.reduce((n, c) => n + c.sent, 0), failed = done.reduce((n, c) => n + c.failed, 0), blocked = done.reduce((n, c) => n + c.blocked, 0);
    return { count: done.length, sent, blocked, rate: sent + failed ? pct(sent, sent + failed) : null };
  }, [campaigns]);
  const shown = filter === "all" ? campaigns : campaigns.filter((c) => c.status === filter);
  const ready = (templates?.length ?? 0) > 0;

  return <AppShell section="Campaigns">
    <div className="page-head">
      <div><h1>Campaigns</h1><p>Send a template to a group of customers. Everyone is checked against their consent first, and anyone who hasn&apos;t opted in, or has opted out, is skipped.</p></div>
      {ready && <button className="button" onClick={() => setComposing(true)}><Plus size={15} /> New campaign</button>}
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    {templates === null ? <div className="metric-grid">{[0, 1, 2, 3].map((i) => <div key={i} className="metric-card"><span className="skeleton" style={{ width: "60%", height: 12 }} /><span className="skeleton" style={{ width: 80, height: 28, marginTop: 12 }} /></div>)}</div>
    : !ready ? <div className="panel"><div className="empty"><div className="empty-icon"><Megaphone size={17} /></div><strong>Add a template first</strong><p>Set up a channel in <Link className="customer-link" href="/settings/integrations/messaging">Messaging</Link>, then publish a WhatsApp, email or SMS template in <Link className="customer-link" href="/settings/templates">Templates</Link>.</p></div></div>
    : <>
      <div className="metric-grid">
        <div className="metric-card"><span className="metric-label">Campaigns sent</span><strong className="metric-value">{totals.count}</strong><span className="metric-note">{templates.length} template{templates.length === 1 ? "" : "s"} ready to use</span></div>
        <div className="metric-card"><span className="metric-label">Messages delivered</span><strong className="metric-value">{totals.sent.toLocaleString("en-IN")}</strong><span className="metric-note">Across all campaigns</span></div>
        <div className="metric-card"><span className="metric-label">Delivery rate</span><strong className="metric-value">{totals.rate === null ? "—" : `${totals.rate}%`}</strong><span className="metric-note">Delivered out of attempted</span></div>
        <div className="metric-card"><span className="metric-label">Skipped for consent</span><strong className="metric-value">{totals.blocked.toLocaleString("en-IN")}</strong><span className="metric-note">Not opted in, or opted out</span></div>
      </div>

      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Show">{([["all", "All"], ["SENDING", "Sending"], ["SENT", "Sent"], ["FAILED", "Failed"]] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>)}</div>
        <span className="toolbar-spacer" /><span className="toolbar-count">{shown.length} campaign{shown.length === 1 ? "" : "s"}</span>
      </div>

      {shown.length ? <div className="campaign-list">{shown.map((c) => {
        const done = c.sent + c.failed + c.blocked;
        return <article key={c.id} className="campaign-card">
          <div className={`campaign-channel ch-${c.channel.toLowerCase()}`}><ChannelMark channel={c.channel} size={18} /></div>
          <div className="campaign-main">
            <div className="campaign-title"><strong>{c.name}</strong><span className={`badge ${STATUS[c.status][1]}`}>{c.status === "SENDING" ? `Sending ${done}/${c.total}` : STATUS[c.status][0]}</span></div>
            <div className="plain-meta">{channelName(c.channel)} · {c.template.name}{c.startedAt ? ` · ${new Date(c.startedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}` : ""}</div>
            <div className="campaign-bar" role="img" aria-label={`${c.sent} delivered, ${c.blocked} skipped, ${c.failed} failed of ${c.total}`}>
              <span className="seg sent" style={{ width: `${pct(c.sent, c.total)}%` }} /><span className="seg blocked" style={{ width: `${pct(c.blocked, c.total)}%` }} /><span className="seg failed" style={{ width: `${pct(c.failed, c.total)}%` }} />
            </div>
          </div>
          <dl className="campaign-stats">
            <div><dt>Audience</dt><dd>{c.total.toLocaleString("en-IN")}</dd></div>
            <div><dt><i className="dot sent" />Delivered</dt><dd>{c.sent.toLocaleString("en-IN")}</dd></div>
            <div><dt><i className="dot blocked" />Skipped</dt><dd>{c.blocked.toLocaleString("en-IN")}</dd></div>
            <div><dt><i className="dot failed" />Failed</dt><dd>{c.failed.toLocaleString("en-IN")}</dd></div>
          </dl>
        </article>; })}</div>
      : <div className="panel"><div className="empty"><div className="empty-icon"><Send size={17} /></div><strong>{campaigns.length ? "No campaigns here" : "No campaigns yet"}</strong><p>{campaigns.length ? "Try another filter." : "Pick a template and an audience; you'll see how many people can receive it before anything is sent."}</p>{!campaigns.length && <button className="button" onClick={() => setComposing(true)}><Plus size={15} /> New campaign</button>}</div></div>}
    </>}

    {composing && templates && <Composer base={base} templates={templates} sources={sources} onClose={() => setComposing(false)} onSent={async () => { setComposing(false); setFilter("all"); await load(); }} />}
  </AppShell>;
}

function Composer({ base, templates, sources, onClose, onSent }: { base: string; templates: Template[]; sources: Source[]; onClose: () => void; onSent: () => Promise<void> }) {
  const [form, setForm] = useState({ name: "", templateId: templates[0]?.id ?? "", sources: [] as string[], statuses: [] as string[] });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const audience = { ...(form.sources.length ? { sources: form.sources } : {}), ...(form.statuses.length ? { statuses: form.statuses } : {}) };
  const change = (next: Partial<typeof form>) => { setForm({ ...form, ...next }); setPreview(null); };
  const toggle = (list: string[], v: string) => list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
  const template = templates.find((t) => t.id === form.templateId);

  async function check() {
    setBusy(true); setError("");
    try { setPreview(await api<Preview>(`${base}/campaigns/preview`, { method: "POST", body: JSON.stringify({ templateId: form.templateId, audience }) })); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to check the audience"); } finally { setBusy(false); }
  }
  async function send(e: FormEvent) {
    e.preventDefault();
    if (!preview) { await check(); return; }
    setBusy(true); setError("");
    try { await api(`${base}/campaigns`, { method: "POST", body: JSON.stringify({ name: form.name, templateId: form.templateId, audience }) }); await onSent(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to start"); setBusy(false); }
  }

  return <SidePanel title="New campaign" onClose={onClose}>
    <form className="side-panel-body" onSubmit={(e) => void send(e)}>
      <div className="composer-step"><span className="step-num">1</span><strong>Message</strong></div>
      <div className="field"><label htmlFor="c-name">Campaign name</label><input id="c-name" required maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="December offer" /></div>
      <div className="template-pick" role="radiogroup" aria-label="Template">
        {templates.map((t) => <button type="button" role="radio" aria-checked={form.templateId === t.id} key={t.id} className="template-option" onClick={() => change({ templateId: t.id })}>
          <span className={`campaign-channel small ch-${t.channel.toLowerCase()}`}><ChannelMark channel={t.channel} size={14} /></span>
          <span className="plain-main"><span className="plain-title">{t.name}</span><span className="plain-meta">{channelName(t.channel)} · {t.purpose.toLowerCase()}</span></span>
          {form.templateId === t.id && <Check size={16} className="template-check" />}
        </button>)}
      </div>

      <div className="composer-step"><span className="step-num">2</span><strong>Audience</strong><span className="muted">Nothing selected means everyone</span></div>
      <div className="field"><span>Customer status</span><div className="chip-row">{CUSTOMER_STATUS.map(([k, l]) => <button type="button" key={k} className={`reason-chip ${form.statuses.includes(k) ? "on" : ""}`} aria-pressed={form.statuses.includes(k)} onClick={() => change({ statuses: toggle(form.statuses, k) })}>{l}</button>)}</div></div>
      {sources.length > 0 && <div className="field"><span>Came from</span><div className="chip-row">{sources.map((s) => <button type="button" key={s.id} className={`reason-chip ${form.sources.includes(s.name) ? "on" : ""}`} aria-pressed={form.sources.includes(s.name)} onClick={() => change({ sources: toggle(form.sources, s.name) })}>{s.name}</button>)}</div></div>}

      <div className="composer-step"><span className="step-num">3</span><strong>Check and send</strong></div>
      {preview ? <div className="audience-card">
        <div className="audience-head"><Users size={16} /><span><strong>{preview.eligible.toLocaleString("en-IN")}</strong> of {preview.matched.toLocaleString("en-IN")} matching customers can receive this {template ? channelName(template.channel) : ""} message</span></div>
        <div className="campaign-bar"><span className="seg sent" style={{ width: `${pct(preview.eligible, preview.matched)}%` }} /><span className="seg blocked" style={{ width: `${100 - pct(preview.eligible, preview.matched)}%` }} /></div>
        {preview.skipped.length > 0 && <ul className="audience-skips">{preview.skipped.map((s) => <li key={s.reason}><span>{s.reason}</span><span>{s.count.toLocaleString("en-IN")}</span></li>)}</ul>}
        {preview.capped && <p className="form-hint" style={{ margin: 0 }}>Only the first 5,000 customers are included.</p>}
      </div> : <p className="form-hint" style={{ margin: 0 }}>See who can receive it before anything is sent. Nobody is messaged until you press Send.</p>}

      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="form-actions">
        {preview ? <button className="button" disabled={busy || !preview.eligible || !form.name.trim()}><Send size={14} /> {busy ? "Starting…" : `Send to ${preview.eligible.toLocaleString("en-IN")}`}</button>
          : <button type="button" className="button" disabled={busy || !form.templateId} onClick={() => void check()}>{busy ? "Checking…" : "Check audience"}</button>}
        <button type="button" className="button secondary" onClick={onClose}>Cancel</button>
      </div>
    </form>
  </SidePanel>;
}
