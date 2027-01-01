"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Copy, FileText, Plus, Search, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { CHANNELS, editable, STAGES, templateState, type Template, type TemplateChannel } from "@/lib/templates";
import { useOrganisationId } from "@/lib/use-organisation";

type Starter = { key: string; name: string; channel: TemplateChannel; subject?: string; added: boolean; needsApproval: boolean };
type Filter = "ALL" | TemplateChannel;

/** Every template, by channel, with the actions that don't need the editor. */
export default function TemplatesPage() {
  const orgId = useOrganisationId();
  const router = useRouter();
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [starters, setStarters] = useState<Starter[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [filter, setFilter] = useState<Filter>("ALL");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const base = `/organisations/${orgId}`;

  const load = useCallback(async () => {
    if (!orgId) return;
    const [list, access] = await Promise.all([
      api<Template[]>(`/organisations/${orgId}/messaging/templates`),
      api<{ permissions: string[] }>(`/organisations/${orgId}/access`).catch(() => ({ permissions: [] as string[] })),
    ]);
    setTemplates(list);
    const manage = access.permissions.includes("campaigns.manage");
    setCanEdit(manage);
    setStarters(manage ? await api<Starter[]>(`/organisations/${orgId}/messaging/starters`).catch(() => null) : null);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : "Templates could not be loaded")); }, [load]);

  async function run(action: () => Promise<unknown>, ok: string) {
    setError(""); setNotice("");
    try { await action(); setNotice(ok); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
  }

  const shown = useMemo(() => (templates ?? []).filter((t) => {
    const c = editable(t);
    return (filter === "ALL" || c.channel === filter) && (!search.trim() || `${c.name} ${c.body} ${c.subject ?? ""}`.toLowerCase().includes(search.trim().toLowerCase()));
  }), [templates, filter, search]);
  const counts = useMemo(() => {
    const n: Partial<Record<Filter, number>> = { ALL: templates?.length ?? 0 };
    for (const t of templates ?? []) n[t.channel] = (n[t.channel] ?? 0) + 1;
    return n;
  }, [templates]);
  const missingStarters = starters?.filter((s) => !s.added && !s.needsApproval) ?? [];

  return <AppShell section="Templates">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Templates</h1>
      <p className="subhead">Reusable messages for WhatsApp, email and SMS, plus LinkedIn messages and call scripts to copy. Placeholders fill in each customer's details and your published <Link className="customer-link" href="/settings/knowledge">Company knowledge</Link>.</p></div>
      {canEdit && <Link className="button" href="/settings/templates/edit"><Plus size={15} /> New template</Link>}</div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}

    <div className="tpl-toolbar">
      <div className="tab-bar" role="tablist" aria-label="Channel">
        {(["ALL", "WHATSAPP", "EMAIL", "SMS", "LINKEDIN", "CALL"] as Filter[]).map((f) => <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? "tab active" : "tab"} onClick={() => setFilter(f)}>
          {f === "ALL" ? "All" : CHANNELS[f].label}<span className="tab-count">{counts[f] ?? 0}</span></button>)}
      </div>
      <label className="tpl-search"><Search size={14} aria-hidden /><input aria-label="Search templates" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
    </div>

    {!templates && !error && <div className="panel" role="status">Loading…</div>}
    {templates && <section className="panel">
      {!shown.length ? <div className="empty"><div className="empty-icon"><FileText size={17} /></div>
        <strong>{templates.length ? "No templates match" : "No templates yet"}</strong>
        <p>{templates.length ? "Try another channel or search." : "Write your first template, or add the starter templates below."}</p>
        {canEdit && !templates.length && <Link className="button secondary" href="/settings/templates/edit">New template</Link>}</div>
        : <ul className="tpl-list">{shown.map((t) => {
          const c = editable(t); const state = templateState(t); const Icon = CHANNELS[c.channel].icon;
          return <li key={t.id} className="tpl-row">
            <Link href={`/settings/templates/edit?id=${t.id}`} className="tpl-row-main">
              <span className="tpl-channel" aria-hidden><Icon size={15} /></span>
              <span className="tpl-row-text">
                <span className="tpl-row-title"><strong>{c.name}</strong>
                  <span className={`badge ${state.tone}`}>{state.label}</span>
                  {c.stage && <span className="badge">{STAGES[c.stage]}</span>}
                  <span className="badge">{CHANNELS[c.channel].label}</span></span>
                <span className="tpl-row-body">{c.subject ? `${c.subject} — ` : ""}{c.body}</span>
              </span>
            </Link>
            {canEdit && <span className="tpl-row-actions">
              <button type="button" className="chip-button" aria-label={`Duplicate ${c.name}`} title="Duplicate" onClick={() => void run(async () => { const copy = await api<Template>(`${base}/messaging/templates/${t.id}/duplicate`, { method: "POST" }); router.push(`/settings/templates/edit?id=${copy.id}`); }, "Duplicated")}><Copy size={12} /></button>
              <button type="button" className="chip-button danger" aria-label={`Delete ${c.name}`} title="Delete" onClick={() => { if (confirm(`Delete "${c.name}"? Messages already sent keep their text.`)) void run(() => api(`${base}/messaging/templates/${t.id}`, { method: "DELETE" }), `"${c.name}" deleted`); }}><Trash2 size={12} /></button>
            </span>}
          </li>;
        })}</ul>}
    </section>}

    {missingStarters.length > 0 && <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Starter templates</div><div className="panel-description">Ready-made emails for your kind of business. Edit them once added.</div></div>
        <button type="button" className="chip-button" onClick={() => void run(() => api(`${base}/messaging/starters`, { method: "POST", body: JSON.stringify({ keys: missingStarters.map((s) => s.key) }) }), "Starter templates added")}><Plus size={12} /> Add all</button></div>
      {missingStarters.map((s) => <div className="starter-row" key={s.key}><div style={{ flex: 1 }}><div className="task-title">{s.name}</div><div className="task-meta">{s.subject}</div></div>
        <button type="button" className="chip-button" onClick={() => void run(() => api(`${base}/messaging/starters`, { method: "POST", body: JSON.stringify({ keys: [s.key] }) }), `${s.name} added`)}>Add</button></div>)}
    </section>}
  </AppShell>;
}
