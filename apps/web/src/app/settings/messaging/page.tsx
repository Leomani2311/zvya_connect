"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { MessageSquare, Plus, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type ChannelName = "WHATSAPP" | "EMAIL" | "SMS";
type Channel = { channel: ChannelName; provider: string; configured: boolean; active: boolean; sender: string | null; hasCredentials: boolean };
type Template = { id: string; name: string; channel: ChannelName; purpose: "MARKETING" | "SERVICE"; subject: string | null; body: string; providerTemplate: string | null; language: string };
const INFO: Record<ChannelName, { label: string; sender: string; secret?: string; help: string }> = {
  WHATSAPP: { label: "WhatsApp (Meta Cloud API)", sender: "Phone number ID", secret: "Permanent access token", help: "From your Meta Business app → WhatsApp → API setup. Templates must be approved by Meta." },
  SMS: { label: "SMS (MSG91)", sender: "Sender ID (6 letters, DLT registered)", secret: "MSG91 auth key", help: "Indian SMS needs DLT registration; each template needs its DLT/MSG91 template ID." },
  EMAIL: { label: "Email (AWS SES)", sender: "Verified from-address", help: "The address must be verified in the AWS SES account the server uses." },
};

export default function MessagingSettingsPage() {
  const orgId = useOrganisationId();
  const [channels, setChannels] = useState<Channel[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [edit, setEdit] = useState<{ channel: ChannelName; sender: string; secret: string; active: boolean } | null>(null);
  const [tpl, setTpl] = useState({ name: "", channel: "WHATSAPP" as ChannelName, purpose: "MARKETING" as Template["purpose"], subject: "", body: "Hi {{first_name}}, ", providerTemplate: "", language: "en" });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const base = `/organisations/${orgId}`;

  const load = useCallback(async () => {
    if (!orgId) return;
    const [c, t] = await Promise.all([api<Channel[]>(`/organisations/${orgId}/messaging/channels`), api<Template[]>(`/organisations/${orgId}/messaging/templates`)]);
    setChannels(c); setTemplates(t);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  async function run(action: () => Promise<unknown>, ok?: string) { setError(""); setNotice(""); try { await action(); if (ok) setNotice(ok); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } }

  function saveChannel(e: FormEvent) {
    e.preventDefault(); if (!edit) return;
    const credentials = edit.secret ? (edit.channel === "SMS" ? { authKey: edit.secret } : edit.channel === "WHATSAPP" ? { accessToken: edit.secret } : undefined) : undefined;
    void run(async () => { await api(`${base}/messaging/channels`, { method: "PUT", body: JSON.stringify({ channel: edit.channel, sender: edit.sender, active: edit.active, credentials }) }); setEdit(null); }, "Channel saved");
  }
  function saveTemplate(e: FormEvent) {
    e.preventDefault();
    void run(async () => { await api(`${base}/messaging/templates`, { method: "POST", body: JSON.stringify({ ...tpl, subject: tpl.subject || undefined, providerTemplate: tpl.providerTemplate || undefined }) }); setTpl({ ...tpl, name: "", body: "Hi {{first_name}}, ", providerTemplate: "", subject: "" }); }, "Template added");
  }

  return <AppShell section="Messaging">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Messaging</h1><p className="subhead">Connect WhatsApp, SMS and email with your own provider accounts. Messages are only sent where consent allows: marketing needs a recorded opt-in on that channel, and any withdrawal blocks sending.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title" style={{ marginBottom: 10 }}>Channels</div>
      {channels.map((c) => <div className="task-row" key={c.channel} style={{ alignItems: "center" }}>
        <MessageSquare size={16} color={c.configured && c.active ? "var(--brand-blue)" : "var(--faint)"} />
        <div style={{ flex: 1 }}><div className="task-title">{INFO[c.channel].label}</div><div className="task-meta">{c.configured ? `${c.active ? "On" : "Off"} · sender ${c.sender}` : "Not set up"}</div></div>
        <span className={`badge ${c.configured && c.active ? "green" : "amber"}`}>{c.configured && c.active ? "ready" : "not sending"}</span>
        <button className="chip-button" onClick={() => setEdit({ channel: c.channel, sender: c.sender ?? "", secret: "", active: c.configured ? c.active : true })}>{c.configured ? "Edit" : "Set up"}</button>
      </div>)}
      {edit && <form className="form-grid" style={{ marginTop: 14 }} onSubmit={saveChannel}>
        <p className="muted" style={{ gridColumn: "1/-1", margin: 0 }}>{INFO[edit.channel].help}</p>
        <div className="field"><label htmlFor="ch-sender">{INFO[edit.channel].sender}</label><input id="ch-sender" required value={edit.sender} onChange={(e) => setEdit({ ...edit, sender: e.target.value })} /></div>
        {INFO[edit.channel].secret && <div className="field"><label htmlFor="ch-secret">{INFO[edit.channel].secret}</label><input id="ch-secret" type="password" autoComplete="off" placeholder={channels.find((c) => c.channel === edit.channel)?.hasCredentials ? "Saved — leave blank to keep" : ""} value={edit.secret} onChange={(e) => setEdit({ ...edit, secret: e.target.value })} /></div>}
        <label className="field" style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" style={{ height: "auto" }} checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} /> <span>Sending on</span></label>
        <div className="form-actions"><button className="button">Save</button><button type="button" className="button secondary" onClick={() => setEdit(null)}>Cancel</button></div>
        <p className="form-hint">Keys are stored encrypted and are never shown again. Only owners and admins can change channels.</p>
      </form>}
    </section>
    <section className="panel">
      <div className="panel-title" style={{ marginBottom: 10 }}>Templates</div>
      {templates.length ? templates.map((t) => <div className="task-row" key={t.id}>
        <div style={{ flex: 1 }}><div className="task-title">{t.name} <span className="badge">{t.channel.toLowerCase()}</span> <span className={`badge ${t.purpose === "MARKETING" ? "amber" : ""}`}>{t.purpose.toLowerCase()}</span></div><div className="task-meta" style={{ whiteSpace: "pre-wrap" }}>{t.body}</div>{t.providerTemplate && <div className="task-meta">Provider template: {t.providerTemplate} ({t.language})</div>}</div>
        <button className="chip-button" aria-label={`Remove ${t.name}`} onClick={() => void run(() => api(`${base}/messaging/templates/${t.id}`, { method: "DELETE" }))}><Trash2 size={11} /></button>
      </div>) : <p className="muted">No templates yet.</p>}
      <form className="form-grid" style={{ marginTop: 14 }} onSubmit={saveTemplate}>
        <div className="field"><label htmlFor="t-name">Name</label><input id="t-name" required maxLength={120} value={tpl.name} onChange={(e) => setTpl({ ...tpl, name: e.target.value })} placeholder="e.g. Appointment reminder" /></div>
        <div className="field"><label htmlFor="t-channel">Channel</label><select id="t-channel" className="select-control" value={tpl.channel} onChange={(e) => setTpl({ ...tpl, channel: e.target.value as ChannelName })}><option value="WHATSAPP">WhatsApp</option><option value="SMS">SMS</option><option value="EMAIL">Email</option></select></div>
        <div className="field"><label htmlFor="t-purpose">Purpose</label><select id="t-purpose" className="select-control" value={tpl.purpose} onChange={(e) => setTpl({ ...tpl, purpose: e.target.value as Template["purpose"] })}><option value="MARKETING">Marketing (needs opt-in)</option><option value="SERVICE">Service, e.g. reminders</option></select></div>
        {tpl.channel === "EMAIL" ? <div className="field"><label htmlFor="t-subject">Subject</label><input id="t-subject" maxLength={200} value={tpl.subject} onChange={(e) => setTpl({ ...tpl, subject: e.target.value })} /></div>
          : <div className="field"><label htmlFor="t-provider">{tpl.channel === "WHATSAPP" ? "Approved WhatsApp template name" : "MSG91 / DLT template ID"}</label><input id="t-provider" required maxLength={120} value={tpl.providerTemplate} onChange={(e) => setTpl({ ...tpl, providerTemplate: e.target.value })} /></div>}
        <div className="field" style={{ gridColumn: "1/-1" }}><label htmlFor="t-body">Message</label><textarea id="t-body" required maxLength={4000} rows={4} value={tpl.body} onChange={(e) => setTpl({ ...tpl, body: e.target.value })} style={{ border: "1px solid var(--line)", borderRadius: 7, padding: 10, font: "inherit", fontSize: 12 }} /></div>
        <div className="form-actions"><button className="button"><Plus size={14} /> Add template</button></div>
        <p className="form-hint">Placeholders: {"{{first_name}}, {{full_name}}, {{clinic_name}}"}. For WhatsApp/SMS, the text must match the template approved with the provider, with placeholders in the same order. Never include health details.</p>
      </form>
    </section>
  </AppShell>;
}
