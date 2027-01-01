"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Bot, Check, ShieldCheck, Sparkles } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { IntegrationsTabs } from "@/components/integrations-tabs";
import { SidePanel } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Provider = "ANTHROPIC" | "OPENAI" | "GOOGLE";
type Key = { provider: Provider; providerName: string; keyHint: string; model: string; requestCount: number; lastUsedAt: string | null; createdAt: string };
type Settings = { provider: "PLATFORM" | Provider; replySuggestions: boolean; platform: { available: boolean; model: string; dailyLimit: number }; keys: Key[] };

const PROVIDERS: Array<{ key: Provider; name: string; product: string; where: string }> = [
  { key: "ANTHROPIC", name: "Anthropic", product: "Claude", where: "Create an API key in the Claude Console (platform.claude.com) under API keys." },
  { key: "OPENAI", name: "OpenAI", product: "ChatGPT", where: "Create an API key on the OpenAI platform (platform.openai.com) under API keys." },
  { key: "GOOGLE", name: "Google", product: "Gemini", where: "Create an API key in Google AI Studio (aistudio.google.com)." },
];
const slug = (p: Provider) => p.toLowerCase();

export default function AiIntegrationPage() {
  const orgId = useOrganisationId();
  const base = `/organisations/${orgId}/ai`;
  const [s, setS] = useState<Settings | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [panel, setPanel] = useState<Provider | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    try { setS(await api<Settings>(`${base}/settings`)); } catch (e) { setError(e instanceof Error ? e.message : "Unable to load AI settings"); }
  }, [orgId, base]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (orgId) api<{ permissions: string[] }>(`/organisations/${orgId}/access`).then((a) => setCanEdit(a.permissions.includes("integrations.manage"))).catch(() => setCanEdit(false)); }, [orgId]);

  async function save(next: { provider?: Settings["provider"]; replySuggestions?: boolean }, message: string) {
    if (!s) return;
    setBusy(true); setError(""); setNotice("");
    try { setS(await api<Settings>(`${base}/settings`, { method: "PUT", body: JSON.stringify({ provider: next.provider ?? s.provider, replySuggestions: next.replySuggestions ?? s.replySuggestions }) })); setNotice(message); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to save"); } finally { setBusy(false); }
  }
  const keyFor = (p: Provider) => s?.keys.find((k) => k.provider === p);
  const activeName = s?.provider === "PLATFORM" ? "Zyva's AI" : PROVIDERS.find((p) => p.key === s?.provider)?.product ?? "";

  return <AppShell section="AI">
    <div className="page-head"><div><h1>Integrations</h1><p>Choose the AI that suggests replies in your Inbox: Zyva&apos;s AI, or your own Claude, ChatGPT or Gemini account.</p></div></div>
    <IntegrationsTabs />
    {error && <div className="error-box" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {!s ? <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div> : <>
      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Suggested replies in the Inbox</div>
          <div className="panel-description">A &quot;Suggest reply&quot; button in each conversation drafts a reply with {activeName}. Your team reads it, edits it and sends it. Nothing goes to a customer by itself.</div></div>
          <label className="switch" title={canEdit ? undefined : "Needs the Manage integrations permission"}><input type="checkbox" aria-label="Suggested replies in the Inbox" checked={s.replySuggestions} disabled={!canEdit || busy} onChange={(e) => void save({ replySuggestions: e.target.checked }, e.target.checked ? "Suggested replies are on" : "Suggested replies are off")} /><span aria-hidden="true" /></label>
        </div>
        <p className="ai-privacy"><ShieldCheck size={14} aria-hidden="true" /><span>When someone asks for a suggestion, the last 20 messages of that conversation and your published <Link className="customer-link" href="/settings/knowledge">Company knowledge</Link> are sent to {activeName}{s.provider === "PLATFORM" ? " (Anthropic's Claude, through Zyva)" : ", under your own account with them"}. Nothing else about your customers is sent.</span></p>
      </section>

      <div className="section-head"><h2>Which AI</h2><span className="muted">Using {activeName}</span></div>
      <div className="ai-grid" role="radiogroup" aria-label="Which AI">
        <article className={`ai-card ${s.provider === "PLATFORM" ? "on" : ""}`}>
          <div className="ai-card-top"><span className="channel-tile ai-tile"><Sparkles size={18} /></span>{s.provider === "PLATFORM" ? <span className="badge green"><Check size={12} /> In use</span> : <span className="badge">Included</span>}</div>
          <div className="channel-name">Zyva&apos;s AI</div>
          <div className="channel-provider">Claude, provided by Zyva. No key needed.</div>
          <dl className="channel-facts"><div><dt>Model</dt><dd>{s.platform.model}</dd></div><div><dt>Suggestions a day</dt><dd>{s.platform.available ? `Up to ${s.platform.dailyLimit}` : "Not set up yet"}</dd></div></dl>
          {s.provider !== "PLATFORM" && canEdit && <button className="button secondary" disabled={busy || !s.platform.available} role="radio" aria-checked="false" onClick={() => void save({ provider: "PLATFORM" }, "Now using Zyva's AI")}>Use Zyva&apos;s AI</button>}
        </article>
        {PROVIDERS.map((p) => { const k = keyFor(p.key); const inUse = s.provider === p.key;
          return <article key={p.key} className={`ai-card ${inUse ? "on" : ""}`}>
            <div className="ai-card-top"><span className="channel-tile ai-tile"><Bot size={18} /></span>{inUse ? <span className="badge green"><Check size={12} /> In use</span> : k ? <span className="badge">Key saved</span> : <span className="badge">Not connected</span>}</div>
            <div className="channel-name">{p.product}</div>
            <div className="channel-provider">Your own {p.name} account</div>
            <dl className="channel-facts">
              <div><dt>Key</dt><dd>{k ? `···${k.keyHint}` : "—"}</dd></div>
              <div><dt>Model</dt><dd className="ai-model">{k?.model ?? "—"}</dd></div>
              {k && <div><dt>Requests</dt><dd>{k.requestCount.toLocaleString("en-IN")}</dd></div>}
            </dl>
            <div className="ai-card-actions">
              {k && !inUse && canEdit && <button className="button secondary" disabled={busy} role="radio" aria-checked="false" onClick={() => void save({ provider: p.key }, `Now using ${p.product}`)}>Use {p.product}</button>}
              {canEdit ? <button className={k ? "button secondary" : "button"} onClick={() => setPanel(p.key)}>{k ? "Manage" : "Connect"}</button> : !k && <span className="form-hint">An admin can connect this.</span>}
            </div>
          </article>; })}
      </div>
      <p className="form-hint" style={{ marginTop: 12 }}>With your own key, your provider bills you for each suggestion, and Zyva doesn&apos;t limit how many you ask for.</p>
    </>}
    {panel && s && orgId && <KeyPanel base={base} provider={PROVIDERS.find((p) => p.key === panel)!} existing={keyFor(panel)} inUse={s.provider === panel} onClose={() => setPanel(null)} onSaved={async (next, message) => { setS(next); setNotice(message); setPanel(null); }} />}
  </AppShell>;
}

function KeyPanel({ base, provider, existing, inUse, onClose, onSaved }: { base: string; provider: (typeof PROVIDERS)[number]; existing?: Key; inUse: boolean; onClose: () => void; onSaved: (s: Settings, message: string) => Promise<void> }) {
  const url = `${base}/keys/${slug(provider.key)}`;
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[] | null>(null);
  const [model, setModel] = useState(existing?.model ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [removing, setRemoving] = useState(false);
  // A saved key: load the models it offers, to change the model without pasting the key again.
  useEffect(() => { if (existing) api<{ models: string[] }>(`${url}/models`).then((r) => setModels(r.models)).catch((e) => setError(e instanceof Error ? e.message : "Couldn't load the models")); }, [existing, url]);

  async function run(fn: () => Promise<void>) { setBusy(true); setError(""); try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); } }
  const check = (e: FormEvent) => { e.preventDefault(); void run(async () => { const r = await api<{ models: string[] }>(`${url}/check`, { method: "POST", body: JSON.stringify({ apiKey }) }); setModels(r.models); setModel(r.models.includes(model) ? model : r.models[0] ?? ""); }); };
  const saveKey = () => run(async () => { const next = await api<Settings>(url, { method: "PUT", body: JSON.stringify({ apiKey, model }) }); setApiKey(""); await onSaved(next, `${provider.product} key saved. Choose "Use ${provider.product}" to switch to it.`); });
  const saveModel = () => run(async () => { await onSaved(await api<Settings>(url, { method: "PATCH", body: JSON.stringify({ model }) }), `${provider.product} now uses ${model}`); });
  const remove = () => run(async () => { await onSaved(await api<Settings>(url, { method: "DELETE" }), inUse ? `${provider.product} key removed. Back to Zyva's AI.` : `${provider.product} key removed`); });
  const newKey = apiKey.trim().length > 0;

  return <SidePanel title={`${existing ? "Manage" : "Connect"} ${provider.product}`} onClose={onClose}>
    <div className="side-panel-body">
      <ol className="setup-steps">
        <li>{provider.where}</li>
        <li>Paste it below and check it. Zyva asks {provider.name} which models your key can use.</li>
        <li>Choose a model and save. The key is stored encrypted and never shown again.</li>
      </ol>
      {existing && <dl className="lead-facts">
        <div><dt>Saved key</dt><dd>···{existing.keyHint}</dd></div>
        <div><dt>Requests</dt><dd>{existing.requestCount.toLocaleString("en-IN")}</dd></div>
        <div><dt>Last used</dt><dd>{existing.lastUsedAt ? new Date(existing.lastUsedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "Not yet"}</dd></div>
      </dl>}
      <form onSubmit={check} style={{ display: "grid", gap: 12 }}>
        <div className="field"><label htmlFor="ai-key">{existing ? "Replace the key" : `${provider.name} API key`}</label>
          <input id="ai-key" type="password" autoComplete="off" spellCheck={false} value={apiKey} onChange={(e) => { setApiKey(e.target.value); if (!existing) setModels(null); }} placeholder={existing ? "Leave blank to keep the saved key" : "Paste the key"} /></div>
        {newKey && <div className="form-actions"><button className="button secondary" disabled={busy || apiKey.trim().length < 20}>{busy && !models ? "Checking…" : "Check key"}</button></div>}
      </form>
      {models && <div className="field"><label htmlFor="ai-model">Model</label>
        <select id="ai-model" className="select-control" value={model} onChange={(e) => setModel(e.target.value)}>{models.map((m) => <option key={m} value={m}>{m}</option>)}</select>
        <small className="form-hint">The list comes from {provider.name}, for your key.</small></div>}
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="form-actions">
        {newKey ? <button className="button" disabled={busy || !models || !model} onClick={() => void saveKey()}>{busy ? "Saving…" : "Save key"}</button>
          : existing && <button className="button" disabled={busy || !model || model === existing.model} onClick={() => void saveModel()}>Save model</button>}
        <button type="button" className="button secondary" onClick={onClose}>Cancel</button>
      </div>
      {existing && (removing
        ? <div className="stage-delete"><span>Remove the {provider.product} key?{inUse ? " Suggestions go back to Zyva's AI." : ""}</span><button className="button danger compact" disabled={busy} onClick={() => void remove()}>Remove</button><button className="button secondary compact" onClick={() => setRemoving(false)}>Cancel</button></div>
        : <button type="button" className="chip-button danger" style={{ justifySelf: "start" }} onClick={() => setRemoving(true)}>Remove key</button>)}
    </div>
  </SidePanel>;
}
