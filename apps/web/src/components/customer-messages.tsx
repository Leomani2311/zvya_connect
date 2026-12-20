"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Send } from "lucide-react";
import { api } from "@/lib/api";

type Template = { id: string; name: string; channel: string; purpose: string };
type Message = { id: string; channel: string; purpose: string; status: string; body: string; blockedReason: string | null; error: string | null; createdAt: string; template: { name: string } | null };
const STATUS_BADGE: Record<string, string> = { SENT: "green", DELIVERED: "green", READ: "green", BLOCKED: "amber", FAILED: "amber" };

/** Send a template to one customer (consent-checked by the server) and show their message history. */
export function CustomerMessages({ organisationId, customerId, onSent }: { organisationId: string; customerId: string; onSent?: () => void }) {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const [t, m] = await Promise.all([api<Template[]>(`/organisations/${organisationId}/messaging/templates`), api<Message[]>(`/organisations/${organisationId}/customers/${customerId}/messages`)]);
    setTemplates(t); setMessages(m); setTemplateId((id) => id || t[0]?.id || "");
  }, [organisationId, customerId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  // Messages are sent by the background worker: refresh while any is still waiting.
  const waiting = messages.some((m) => m.status === "QUEUED");
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { void load().catch(() => undefined); }, 3000);
    return () => clearInterval(timer);
  }, [waiting, load]);

  async function send() {
    setBusy(true); setError("");
    try { await api(`/organisations/${organisationId}/messages`, { method: "POST", body: JSON.stringify({ customerId, templateId }) }); await load(); onSent?.(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to send"); } finally { setBusy(false); }
  }

  return <section className="panel"><div className="panel-heading"><div><div className="panel-title">Messages</div><div className="panel-description">Checked against this customer&apos;s consent before sending.</div></div></div>
    {error && <p className="error-text">{error}</p>}
    {templates.length ? <div className="form-actions" style={{ flexWrap: "wrap" }}>
      <select aria-label="Template" className="select-control" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>{templates.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.channel.toLowerCase()}</option>)}</select>
      <button className="button" disabled={busy || !templateId} onClick={() => void send()}><Send size={14} /> {busy ? "Sending…" : "Send"}</button>
    </div> : <p className="muted">No templates yet. <Link className="customer-link" href="/settings/messaging">Set up messaging</Link>.</p>}
    {messages.map((m) => <div className="consent-row" key={m.id}><div style={{ minWidth: 0 }}><div className="task-title">{m.template?.name ?? "Message"} · {m.channel.toLowerCase()}</div><div className="task-meta" style={{ whiteSpace: "pre-wrap" }}>{m.body}</div>{(m.blockedReason || m.error) && <div className="task-meta" style={{ color: "var(--gold-600)" }}>{m.blockedReason ?? m.error}</div>}<div className="task-meta">{new Date(m.createdAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div></div><span className={`badge ${STATUS_BADGE[m.status] ?? ""}`}>{m.status.toLowerCase()}</span></div>)}
  </section>;
}
