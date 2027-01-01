"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { ChevronRight, Code2, KeyRound, MapPinned, MessageSquare, Megaphone, Plus, Send, Trash2, Webhook } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { IntegrationsTabs } from "@/components/integrations-tabs";
import { SidePanel } from "@/components/knowledge-items";
import { api, API_URL } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Key = { id: string; name: string; prefix: string; scopes: string[]; lastUsedAt: string | null; revokedAt: string | null; createdAt: string };
type Hook = { id: string; url: string; events: string[]; active: boolean; lastStatus: number | null; lastDeliveredAt: string | null; failureCount: number };
type Channel = { channel: string; configured: boolean; active: boolean };
type Connections = { channels: Channel[] | null; maps: boolean | null; googleAds: boolean | null };

const SCOPES = [["leads:write", "Create leads", "Send enquiries in from forms, ads or other tools"], ["leads:read", "Read leads", "List leads, for example to sync them elsewhere"], ["customers:read", "Read customers", "List customers and their contact details"]] as const;
const EVENT_GROUPS = [["Leads", [["lead.created", "A lead is added"], ["lead.stage_changed", "A lead moves stage"]]], ["Customers", [["customer.created", "A customer is added"]]], ["Appointments", [["appointment.created", "An appointment is booked"], ["appointment.updated", "An appointment changes"]]]] as const;
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export default function IntegrationsPage() {
  const orgId = useOrganisationId();
  const base = `/organisations/${orgId}/integrations`;
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [hooks, setHooks] = useState<Hook[] | null>(null);
  const [conn, setConn] = useState<Connections>({ channels: null, maps: null, googleAds: null });
  const [panel, setPanel] = useState<"key" | "hook" | null>(null);
  const [secret, setSecret] = useState<{ label: string; value: string } | null>(null);
  const [revoking, setRevoking] = useState<string>("");
  const [showRevoked, setShowRevoked] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    const [k, h] = await Promise.all([api<Key[]>(`/organisations/${orgId}/integrations/api-keys`), api<Hook[]>(`/organisations/${orgId}/integrations/webhooks`)]);
    setKeys(k); setHooks(h);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);
  useEffect(() => {
    if (!orgId) return;
    // Status of the other places things connect; a feature that is off reads as unavailable.
    void Promise.all([
      api<Channel[]>(`/organisations/${orgId}/messaging/channels`).catch(() => null),
      api<{ connected: boolean }>(`/organisations/${orgId}/prospecting/connection`).then((c) => c.connected).catch(() => null),
      api<Array<{ platform: string; active: boolean }>>(`/organisations/${orgId}/ad-leads`).then((l) => l.some((c) => c.platform === "GOOGLE_ADS" && c.active)).catch(() => null),
    ]).then(([channels, maps, googleAds]) => setConn({ channels, maps, googleAds }));
  }, [orgId]);
  async function run(action: () => Promise<unknown>) { setError(""); setNotice(""); try { await action(); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } }

  const liveKeys = keys?.filter((k) => !k.revokedAt) ?? [];
  const revoked = keys?.filter((k) => k.revokedAt) ?? [];
  const channelsOn = conn.channels?.filter((c) => c.configured && c.active).length ?? 0;
  const cards = [
    { icon: MessageSquare, name: "Messaging channels", href: "/settings/integrations/messaging", state: conn.channels === null ? null : channelsOn ? `${channelsOn} of ${conn.channels.length} connected` : "Not connected", on: channelsOn > 0, hint: "WhatsApp, SMS and email" },
    { icon: Megaphone, name: "Google Ads lead forms", href: "/settings/integrations/messaging", state: conn.googleAds === null ? "Not available" : conn.googleAds ? "Connected" : "Not connected", on: !!conn.googleAds, hint: "Leads from ad forms, straight in" },
    { icon: MapPinned, name: "Google Maps", href: "/settings/integrations/maps", state: conn.maps === null ? "Not available" : conn.maps ? "Connected" : "Not connected", on: !!conn.maps, hint: "Find businesses to prospect" },
    { icon: Code2, name: "Apps and developers", href: "#developers", state: `${liveKeys.length} key${liveKeys.length === 1 ? "" : "s"} · ${hooks?.length ?? 0} webhook${hooks?.length === 1 ? "" : "s"}`, on: liveKeys.length + (hooks?.length ?? 0) > 0, hint: "Zapier, Make or your own code" },
  ];

  return <AppShell section="Integrations">
    <div className="page-head"><div><h1>Integrations</h1><p>Connect Zyva Connect to the tools you already use. Only owners and admins can see this page.</p></div></div>
    <IntegrationsTabs />
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
    {notice && <div className="form-message success" role="status" style={{ marginBottom: 16 }}>{notice}</div>}

    <div className="connect-grid">{cards.map((c) => <Link key={c.name} href={c.href} className="connect-card">
      <span className="module-icon"><c.icon size={18} /></span>
      <span className="plain-main"><span className="plain-title">{c.name}</span><span className="plain-meta">{c.hint}</span></span>
      <span className={`module-state ${c.on ? "on" : ""}`}><span className="dot" />{c.state ?? "…"}</span>
      <ChevronRight size={16} className="connect-arrow" aria-hidden="true" />
    </Link>)}</div>

    {secret && <section className="panel secret-panel" role="alert">
      <div className="panel-title">Copy your {secret.label} now</div>
      <p className="panel-description">It won&apos;t be shown again. Keep it in a password manager or your integration tool.</p>
      <pre className="code-box">{secret.value}</pre>
      <div className="form-actions"><button className="button secondary" onClick={() => { void navigator.clipboard.writeText(secret.value); setNotice(`${secret.label} copied`); }}>Copy</button><button className="button" onClick={() => setSecret(null)}>I&apos;ve saved it</button></div>
    </section>}

    <div id="developers" className="dev-grid">
      <section className="panel flush">
        <div className="panel-heading padded"><div><div className="panel-title"><KeyRound size={15} className="title-icon" />API keys</div><div className="panel-description">Let another system send leads in or read your data.</div></div><button className="button compact" onClick={() => setPanel("key")}><Plus size={14} /> New key</button></div>
        {!keys ? <div style={{ padding: 20 }}><span className="skeleton" style={{ width: "50%", height: 14 }} /></div>
          : liveKeys.length === 0 ? <div className="empty"><div className="empty-icon"><KeyRound size={17} /></div><strong>No API keys</strong><p>Create one for Zapier, Make or your developer.</p></div>
          : <ul className="int-list">{liveKeys.map((k) => <li key={k.id}>
            <span className="plain-main"><span className="plain-title">{k.name}</span><span className="plain-meta"><code>zk_{k.prefix}_…</code> · {k.lastUsedAt ? `Last used ${when(k.lastUsedAt)}` : "Never used"}</span>
              <span className="scope-chips">{k.scopes.map((s) => <span key={s} className="preset-stage">{SCOPES.find(([x]) => x === s)?.[1] ?? s}</span>)}</span></span>
            {revoking === k.id ? <span className="int-actions"><button className="button danger compact" onClick={() => { setRevoking(""); void run(() => api(`${base}/api-keys/${k.id}`, { method: "DELETE" })); }}>Revoke</button><button className="button secondary compact" onClick={() => setRevoking("")}>Cancel</button></span>
              : <button className="button secondary compact" onClick={() => setRevoking(k.id)}>Revoke</button>}
          </li>)}</ul>}
        {revoked.length > 0 && <div className="hidden-group"><button type="button" className="hidden-toggle" aria-expanded={showRevoked} onClick={() => setShowRevoked(!showRevoked)}>Revoked keys <span className="tab-count">{revoked.length}</span></button>
          {showRevoked && <ul className="int-list muted-list">{revoked.map((k) => <li key={k.id}><span className="plain-main"><span className="plain-title">{k.name}</span><span className="plain-meta"><code>zk_{k.prefix}_…</code> · revoked {when(k.revokedAt!)}</span></span></li>)}</ul>}</div>}
      </section>

      <section className="panel flush">
        <div className="panel-heading padded"><div><div className="panel-title"><Webhook size={15} className="title-icon" />Webhooks</div><div className="panel-description">Tell another system when something happens here.</div></div><button className="button compact" onClick={() => setPanel("hook")}><Plus size={14} /> New webhook</button></div>
        {!hooks ? <div style={{ padding: 20 }}><span className="skeleton" style={{ width: "50%", height: 14 }} /></div>
          : hooks.length === 0 ? <div className="empty"><div className="empty-icon"><Webhook size={17} /></div><strong>No webhooks</strong><p>Send new leads or bookings to another tool as they happen.</p></div>
          : <ul className="int-list">{hooks.map((h) => { const failing = h.failureCount > 0; const health = h.lastStatus === null ? "No deliveries yet" : failing ? `${h.failureCount} failed in a row · last response ${h.lastStatus || "none"}` : `Delivered ${h.lastDeliveredAt ? when(h.lastDeliveredAt) : ""}`; return <li key={h.id}>
            <span className="plain-main"><span className="plain-title hook-url">{h.url}</span>
              <span className={`module-state ${h.lastStatus !== null && !failing ? "on" : ""} ${failing ? "failing" : ""}`}><span className="dot" />{health}</span>
              <span className="scope-chips">{h.events.map((e) => <span key={e} className="preset-stage">{e}</span>)}</span></span>
            <span className="int-actions">
              <button className="button secondary compact" onClick={() => void run(async () => { const r = await api<{ ok: boolean; status: number }>(`${base}/webhooks/${h.id}/test`, { method: "POST" }); setNotice(r.ok ? `Test delivered (HTTP ${r.status})` : `Test failed (${r.status || "no response"})`); })}><Send size={13} /> Test</button>
              <button className="icon-button small" aria-label={`Delete webhook ${h.url}`} onClick={() => void run(() => api(`${base}/webhooks/${h.id}`, { method: "DELETE" }))}><Trash2 size={14} /></button>
            </span>
          </li>; })}</ul>}
      </section>
    </div>

    <details className="panel dev-docs">
      <summary><Code2 size={15} /> For developers: sending leads and checking webhook signatures</summary>
      <div className="dev-docs-body">
        <p className="panel-description">Create a lead with a key that can create leads. Repeat enquiries are matched to existing customers by phone or email, and your automation rules run as usual.</p>
        <pre className="code-box">{`POST ${API_URL}/public-api/v1/leads
Authorization: Bearer zk_…
Content-Type: application/json

{ "fullName": "Aarav Mehta", "phone": "9876543210",
  "source": "Facebook", "email": "optional@example.com" }`}</pre>
        <p className="panel-description">Each webhook delivery is signed with the header <code>x-zyva-signature: t=…,v1=…</code>, where v1 is HMAC-SHA256 of <code>t.body</code> with your signing secret. Failed deliveries are retried twice.</p>
      </div>
    </details>

    {panel === "key" && <NewKey base={base} onClose={() => setPanel(null)} onCreated={async (v) => { setPanel(null); setSecret({ label: "API key", value: v }); await load(); }} />}
    {panel === "hook" && <NewHook base={base} onClose={() => setPanel(null)} onCreated={async (v) => { setPanel(null); setSecret({ label: "webhook signing secret", value: v }); await load(); }} />}
  </AppShell>;
}

const toggle = (list: string[], v: string) => list.includes(v) ? list.filter((x) => x !== v) : [...list, v];

function NewKey({ base, onClose, onCreated }: { base: string; onClose: () => void; onCreated: (key: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["leads:write"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { const r = await api<{ key: string }>(`${base}/api-keys`, { method: "POST", body: JSON.stringify({ name, scopes }) }); await onCreated(r.key); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to create the key"); setBusy(false); }
  }
  return <SidePanel title="New API key" onClose={onClose}>
    <form className="side-panel-body" onSubmit={(e) => void save(e)}>
      <div className="field"><label htmlFor="k-name">Name</label><input id="k-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="What it's for, e.g. Zapier – Facebook lead ads" autoFocus /></div>
      <div className="field"><span>What it can do</span><div className="check-cards">{SCOPES.map(([s, l, h]) => <label key={s} className="switch-row check-card"><input type="checkbox" checked={scopes.includes(s)} onChange={() => setScopes(toggle(scopes, s))} /><span><strong>{l}</strong><small>{h}</small></span></label>)}</div>
        <span className="form-hint">Give each tool only what it needs. You can revoke a key at any time.</span></div>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="form-actions"><button className="button" disabled={busy || !scopes.length || !name.trim()}>{busy ? "Creating…" : "Create key"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </SidePanel>;
}

function NewHook({ base, onClose, onCreated }: { base: string; onClose: () => void; onCreated: (secret: string) => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["lead.created"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { const r = await api<{ secret: string }>(`${base}/webhooks`, { method: "POST", body: JSON.stringify({ url, events }) }); await onCreated(r.secret); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to add the webhook"); setBusy(false); }
  }
  return <SidePanel title="New webhook" onClose={onClose}>
    <form className="side-panel-body" onSubmit={(e) => void save(e)}>
      <div className="field"><label htmlFor="h-url">Address (https)</label><input id="h-url" type="url" required maxLength={500} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.zapier.com/…" autoFocus /></div>
      <div className="field"><span>Send when</span>{EVENT_GROUPS.map(([group, list]) => <div key={group} className="event-group"><span className="event-group-name">{group}</span>
        <div className="check-cards">{list.map(([ev, l]) => <label key={ev} className="switch-row check-card"><input type="checkbox" checked={events.includes(ev)} onChange={() => setEvents(toggle(events, ev))} /><span><strong>{l}</strong><small><code>{ev}</code></small></span></label>)}</div></div>)}</div>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="form-actions"><button className="button" disabled={busy || !events.length || !url.trim()}>{busy ? "Adding…" : "Add webhook"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form>
  </SidePanel>;
}
