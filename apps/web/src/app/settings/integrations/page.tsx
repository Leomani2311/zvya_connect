"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { KeyRound, Plus, Trash2, Webhook } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api, API_URL } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Key = { id: string; name: string; prefix: string; scopes: string[]; lastUsedAt: string | null; revokedAt: string | null; createdAt: string };
type Hook = { id: string; url: string; events: string[]; active: boolean; lastStatus: number | null; lastDeliveredAt: string | null; failureCount: number };
const SCOPES = [["leads:write", "Create leads"], ["leads:read", "Read leads"], ["customers:read", "Read customers"]] as const;
const EVENTS = ["lead.created", "lead.stage_changed", "customer.created", "appointment.created", "appointment.updated"] as const;

export default function IntegrationsPage() {
  const orgId = useOrganisationId();
  const [keys, setKeys] = useState<Key[]>([]);
  const [hooks, setHooks] = useState<Hook[]>([]);
  const [keyForm, setKeyForm] = useState({ name: "", scopes: ["leads:write"] as string[] });
  const [hookForm, setHookForm] = useState({ url: "", events: ["lead.created"] as string[] });
  const [secret, setSecret] = useState<{ label: string; value: string } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const base = `/organisations/${orgId}/integrations`;

  const load = useCallback(async () => {
    if (!orgId) return;
    const [k, h] = await Promise.all([api<Key[]>(`/organisations/${orgId}/integrations/api-keys`), api<Hook[]>(`/organisations/${orgId}/integrations/webhooks`)]);
    setKeys(k); setHooks(h);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  async function run(action: () => Promise<unknown>) { setError(""); setNotice(""); try { await action(); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } }
  const toggle = (list: string[], v: string) => list.includes(v) ? list.filter((x) => x !== v) : [...list, v];

  function createKey(e: FormEvent) { e.preventDefault(); void run(async () => { const r = await api<{ key: string }>(`${base}/api-keys`, { method: "POST", body: JSON.stringify(keyForm) }); setSecret({ label: "API key", value: r.key }); setKeyForm({ name: "", scopes: ["leads:write"] }); }); }
  function createHook(e: FormEvent) { e.preventDefault(); void run(async () => { const r = await api<{ secret: string }>(`${base}/webhooks`, { method: "POST", body: JSON.stringify(hookForm) }); setSecret({ label: "Webhook signing secret", value: r.secret }); setHookForm({ url: "", events: ["lead.created"] }); }); }

  return <AppShell section="Integrations">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Integrations</h1><p className="subhead">Connect website forms, ad platforms (through Zapier, Make or your developer) and other systems. Only owners and admins can see this page.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {secret && <section className="panel" style={{ marginBottom: 16, borderColor: "var(--blue-500)" }}><div className="panel-title">Copy your {secret.label} now</div><p className="muted">It will not be shown again. Store it in a password manager or your integration tool.</p><pre className="code-box">{secret.value}</pre><div className="form-actions"><button className="button secondary" onClick={() => void navigator.clipboard.writeText(secret.value)}>Copy</button><button className="button" onClick={() => setSecret(null)}>Done</button></div></section>}
    <div className="content-grid">
      <section className="panel">
        <div className="panel-title" style={{ marginBottom: 10 }}><KeyRound size={14} style={{ verticalAlign: "middle" }} /> API keys</div>
        {keys.map((k) => <div className="task-row" key={k.id} style={{ alignItems: "center", opacity: k.revokedAt ? .55 : 1 }}>
          <div style={{ flex: 1 }}><div className="task-title">{k.name} <code>zk_{k.prefix}_…</code></div><div className="task-meta">{k.scopes.join(", ")} · {k.revokedAt ? "revoked" : k.lastUsedAt ? `last used ${new Date(k.lastUsedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}` : "never used"}</div></div>
          {!k.revokedAt && <button className="chip-button" onClick={() => void run(() => api(`${base}/api-keys/${k.id}`, { method: "DELETE" }))}>Revoke</button>}
        </div>)}
        <form onSubmit={createKey} style={{ marginTop: 12 }}>
          <div className="field"><label htmlFor="k-name">Key name</label><input id="k-name" required maxLength={120} value={keyForm.name} onChange={(e) => setKeyForm({ ...keyForm, name: e.target.value })} placeholder="e.g. Zapier – Facebook lead ads" /></div>
          <div className="check-grid">{SCOPES.map(([s, l]) => <label key={s}><input type="checkbox" checked={keyForm.scopes.includes(s)} onChange={() => setKeyForm({ ...keyForm, scopes: toggle(keyForm.scopes, s) })} /> {l}</label>)}</div>
          <button className="button" disabled={!keyForm.scopes.length}><Plus size={14} /> Create key</button>
        </form>
        <div className="panel-title" style={{ margin: "18px 0 6px" }}>Create a lead from another system</div>
        <pre className="code-box">{`POST ${API_URL}/public-api/v1/leads
Authorization: Bearer zk_…
Content-Type: application/json

{ "fullName": "Aarav Mehta", "phone": "9876543210",
  "source": "Facebook", "email": "optional@example.com" }`}</pre>
        <p className="public-note">Repeat callers are matched to existing customers by phone/email, and your automation rules run as usual.</p>
      </section>
      <section className="panel">
        <div className="panel-title" style={{ marginBottom: 10 }}><Webhook size={14} style={{ verticalAlign: "middle" }} /> Webhooks</div>
        {hooks.map((h) => <div className="task-row" key={h.id} style={{ alignItems: "center" }}>
          <div style={{ flex: 1, minWidth: 0 }}><div className="task-title" style={{ overflowWrap: "anywhere" }}>{h.url}</div><div className="task-meta">{h.events.join(", ")}</div><div className="task-meta">{h.lastStatus === null ? "No deliveries yet" : `Last response ${h.lastStatus || "no response"}${h.failureCount ? ` · ${h.failureCount} failed in a row` : ""}`}</div></div>
          <button className="chip-button" onClick={() => void run(async () => { const r = await api<{ ok: boolean; status: number }>(`${base}/webhooks/${h.id}/test`, { method: "POST" }); setNotice(r.ok ? `Test delivered (HTTP ${r.status})` : `Test failed (${r.status || "no response"})`); })}>Send test</button>
          <button className="chip-button" aria-label="Delete webhook" onClick={() => void run(() => api(`${base}/webhooks/${h.id}`, { method: "DELETE" }))}><Trash2 size={11} /></button>
        </div>)}
        <form onSubmit={createHook} style={{ marginTop: 12 }}>
          <div className="field"><label htmlFor="h-url">HTTPS URL</label><input id="h-url" required maxLength={500} value={hookForm.url} onChange={(e) => setHookForm({ ...hookForm, url: e.target.value })} placeholder="https://hooks.zapier.com/…" /></div>
          <div className="check-grid">{EVENTS.map((ev) => <label key={ev}><input type="checkbox" checked={hookForm.events.includes(ev)} onChange={() => setHookForm({ ...hookForm, events: toggle(hookForm.events, ev) })} /> {ev}</label>)}</div>
          <button className="button" disabled={!hookForm.events.length}><Plus size={14} /> Add webhook</button>
        </form>
        <p className="public-note">Each delivery is signed: header <code>x-zyva-signature: t=…,v1=…</code>, where v1 = HMAC-SHA256(secret, "t.body"). Failed deliveries are retried twice.</p>
      </section>
    </div>
  </AppShell>;
}
