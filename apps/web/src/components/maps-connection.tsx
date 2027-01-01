"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";

type Connection = { connected: boolean; keyHint?: string; requestCount?: number; lastUsedAt?: string | null };

/** The business's own Google Maps key, used by Prospecting: connect, replace or remove it. */
export function MapsConnection({ orgId }: { orgId: string }) {
  const base = `/organisations/${orgId}/prospecting`;
  const [connection, setConnection] = useState<Connection | null>(null);
  const [denied, setDenied] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setConnection(await api<Connection>(`${base}/connection`)); setDenied(""); }
    catch (e) { setDenied(e instanceof Error ? e.message : "Google Maps isn't available"); }
  }, [base]);
  useEffect(() => { void load(); }, [load]);

  async function remove() {
    setError("");
    try { await api(`${base}/connection`, { method: "DELETE" }); setRemoving(false); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to remove the key"); }
  }

  if (denied) return <div className="panel"><div className="empty"><strong>Google Maps isn&apos;t available</strong><p>{denied}</p></div></div>;
  if (!connection) return <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div>;
  return <div className="prospect-setup">
    <section className="panel">
      {connection.connected ? <>
        <div className="panel-heading"><div><div className="panel-title">Google Maps is connected</div><div className="panel-description">Used by <Link className="customer-link" href="/prospecting">Prospecting</Link> to find businesses and show their details.</div></div><span className="module-state on"><span className="dot" />Connected</span></div>
        <dl className="lead-facts">
          <div><dt>Key</dt><dd>···{connection.keyHint}</dd></div>
          <div><dt>Requests to Google</dt><dd>{connection.requestCount?.toLocaleString("en-IN")}</dd></div>
          <div><dt>Last used</dt><dd>{connection.lastUsedAt ? new Date(connection.lastUsedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "Not yet"}</dd></div>
        </dl>
        <p className="form-hint">Google bills your Google Cloud account for these requests. Compare this count with your Google bill.</p>
        {error && <div className="error-box" role="alert">{error}</div>}
        {replacing ? <KeyForm base={base} label="Check and replace" onSaved={async () => { setReplacing(false); await load(); }} onCancel={() => setReplacing(false)} />
          : removing ? <div className="stage-delete"><span>Remove the key? Saved lists stay, but names and search need a key.</span><button className="button danger compact" onClick={() => void remove()}>Remove key</button><button className="button secondary compact" onClick={() => setRemoving(false)}>Cancel</button></div>
          : <div className="form-actions"><button className="button secondary" onClick={() => setReplacing(true)}>Replace key</button><button className="button secondary" onClick={() => setRemoving(true)}>Remove</button></div>}
      </> : <>
        <div className="panel-title">Connect Google Maps</div>
        <p className="panel-description" style={{ marginBottom: 16 }}>Prospecting uses your own Google Maps key, so searches are billed to your Google Cloud account. Google gives a monthly free allowance.</p>
        <ol className="setup-steps">
          <li>In <a className="customer-link" href="https://console.cloud.google.com/" target="_blank" rel="noreferrer">Google Cloud</a>, create a project and turn on billing.</li>
          <li>Enable <strong>Places API (New)</strong> for the project.</li>
          <li>Create an API key, restrict it to Places API (New), and paste it below.</li>
        </ol>
        <KeyForm base={base} label="Check and save" onSaved={load} />
        <p className="form-hint">Only someone who can manage integrations can add the key. It&apos;s stored encrypted and never shown again.</p>
      </>}
    </section>
    <section className="panel">
      <div className="panel-title">How your data is kept</div>
      <ul className="plain-bullets">
        <li>Google lets you store a business&apos;s place ID, not its details. Saved prospects keep only that ID, with your status and notes.</li>
        <li>Names, addresses and phone numbers are looked up live each time you open a list.</li>
        <li>When you turn a prospect into a lead, you confirm the details, and from then on they&apos;re your own customer record.</li>
      </ul>
    </section>
  </div>;
}

function KeyForm({ base, label, onSaved, onCancel }: { base: string; label: string; onSaved: () => Promise<void>; onCancel?: () => void }) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { await api(`${base}/connection`, { method: "PUT", body: JSON.stringify({ apiKey }) }); setApiKey(""); await onSaved(); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to save the key"); } finally { setBusy(false); }
  }
  return <form onSubmit={(e) => void save(e)} style={{ display: "grid", gap: 12 }}>
    <div className="field"><label htmlFor="maps-key">Google Maps API key</label><input id="maps-key" required autoComplete="off" spellCheck={false} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="AIza…" /></div>
    {error && <div className="error-box" role="alert">{error}</div>}
    <div className="form-actions"><button className="button" disabled={busy || apiKey.length < 20}>{busy ? "Checking with Google…" : label}</button>{onCancel && <button type="button" className="button secondary" onClick={onCancel}>Cancel</button>}</div>
  </form>;
}
