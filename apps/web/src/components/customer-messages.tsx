"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Copy, Send } from "lucide-react";
import { api } from "@/lib/api";
import { CHANNELS, isSendable, type Preview, type Template } from "@/lib/templates";

type Message = { id: string; channel: string; purpose: string; status: string; direction?: "INBOUND" | "OUTBOUND"; body: string; blockedReason: string | null; error: string | null; createdAt: string; template: { name: string } | null };
const STATUS_BADGE: Record<string, string> = { RECEIVED: "blue", SENT: "green", DELIVERED: "green", READ: "green", BLOCKED: "amber", FAILED: "amber" };

/** Send a template to one customer (consent-checked by the server) and show their message history. */
export function CustomerMessages({ organisationId, customerId, onSent }: { organisationId: string; customerId: string; onSent?: () => void }) {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [copyId, setCopyId] = useState("");
  const [copyText, setCopyText] = useState<Preview | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const [t, m] = await Promise.all([api<Template[]>(`/organisations/${organisationId}/messaging/templates`), api<Message[]>(`/organisations/${organisationId}/customers/${customerId}/messages`)]);
    // Only published templates are used; LinkedIn messages and call scripts are copied, not sent.
    const live = t.filter((x) => x.status === "PUBLISHED");
    setTemplates(live); setMessages(m);
    setTemplateId((id) => id || live.find((x) => isSendable(x.channel))?.id || "");
    setCopyId((id) => id || live.find((x) => !isSendable(x.channel))?.id || "");
  }, [organisationId, customerId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  // Messages are sent by the background worker: refresh while any is still waiting.
  const waiting = messages.some((m) => m.status === "QUEUED");
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { void load().catch(() => undefined); }, 3000);
    return () => clearInterval(timer);
  }, [waiting, load]);

  // The copy-out text, filled in for this customer by the server.
  useEffect(() => {
    const t = templates.find((x) => x.id === copyId);
    if (!t) { setCopyText(null); return; }
    api<Preview>(`/organisations/${organisationId}/messaging/templates/preview`, { method: "POST", body: JSON.stringify({ channel: t.channel, body: t.body, productId: t.productId, customerId }) })
      .then(setCopyText).catch((e) => setError(e instanceof Error ? e.message : "Could not fill in the template"));
  }, [copyId, templates, organisationId, customerId]);

  async function copy() {
    if (!copyText) return;
    await navigator.clipboard.writeText(copyText.text);
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  }

  async function send() {
    setBusy(true); setError("");
    try { await api(`/organisations/${organisationId}/messages`, { method: "POST", body: JSON.stringify({ customerId, templateId }) }); await load(); onSent?.(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to send"); } finally { setBusy(false); }
  }

  return <section className="panel"><div className="panel-heading"><div><div className="panel-title">Messages</div><div className="panel-description">Checked against this customer&apos;s consent before sending.</div></div></div>
    {error && <p className="error-text">{error}</p>}
    {templates.some((t) => isSendable(t.channel)) ? <div className="form-actions" style={{ flexWrap: "wrap" }}>
      <select aria-label="Template" className="select-control" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>{templates.filter((t) => isSendable(t.channel)).map((t) => <option key={t.id} value={t.id}>{t.name} · {CHANNELS[t.channel].label}</option>)}</select>
      <button className="button" disabled={busy || !templateId} onClick={() => void send()}><Send size={14} /> {busy ? "Sending…" : "Send"}</button>
    </div> : <p className="muted">No published templates yet. <Link className="customer-link" href="/settings/templates">Write one</Link>.</p>}
    {templates.some((t) => !isSendable(t.channel)) && <div className="copy-out">
      <div className="form-actions" style={{ flexWrap: "wrap" }}>
        <select aria-label="LinkedIn message or call script" className="select-control" value={copyId} onChange={(e) => setCopyId(e.target.value)}>{templates.filter((t) => !isSendable(t.channel)).map((t) => <option key={t.id} value={t.id}>{t.name} · {CHANNELS[t.channel].label}</option>)}</select>
        <button className="button secondary" disabled={!copyText} onClick={() => void copy()}><Copy size={14} /> {copied ? "Copied" : "Copy"}</button>
      </div>
      {copyText && <div className="copy-out-text">{copyText.text}</div>}
      {copyText && copyText.missing.length > 0 && <div className="task-meta" style={{ color: "var(--gold-600)" }}>{copyText.missing.join(". ")}</div>}
    </div>}
    {messages.map((m) => <div className="consent-row" key={m.id}><div style={{ minWidth: 0 }}><div className="task-title">{m.direction === "INBOUND" ? "Customer reply" : m.template?.name ?? "Message"} · {m.channel.toLowerCase()}</div><div className="task-meta" style={{ whiteSpace: "pre-wrap" }}>{m.body}</div>{(m.blockedReason || m.error) && <div className="task-meta" style={{ color: "var(--gold-600)" }}>{m.blockedReason ?? m.error}</div>}<div className="task-meta">{new Date(m.createdAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div></div><span className={`badge ${STATUS_BADGE[m.status] ?? ""}`}>{m.status.toLowerCase()}</span></div>)}
  </section>;
}
