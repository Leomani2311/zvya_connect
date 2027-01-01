"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { MessageSquare } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type ChannelName = "WHATSAPP" | "EMAIL" | "SMS";
type Channel = { channel: ChannelName; provider: string; configured: boolean; active: boolean; sender: string | null; hasCredentials: boolean };
type Template = { id: string; status: "DRAFT" | "PUBLISHED"; draft: unknown };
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
      <div className="panel-heading"><div><div className="panel-title">Templates</div>
        <div className="panel-description">{templates.length ? `${templates.filter((t) => t.status === "PUBLISHED").length} published, ${templates.filter((t) => t.status === "DRAFT" || t.draft).length} with unpublished changes.` : "No templates yet."} Write WhatsApp, email and SMS messages, LinkedIn messages and call scripts in the template editor.</div></div>
        <Link className="button secondary" href="/settings/templates">Open templates</Link></div>
    </section>
  </AppShell>;
}
