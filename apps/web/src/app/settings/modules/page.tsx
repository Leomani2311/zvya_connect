"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Bot, Check, Lock, Sparkles, X, Zap } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CatalogIcon } from "@/components/catalog-icon";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";
import { useWorkspace, WORKSPACE_CHANGED, type WorkspaceModule, type WorkspaceWorkflow } from "@/lib/workspace";

type Access = { permissions: string[] };

const FORBIDDEN_LABELS: Record<string, string> = {
  clinical_advice: "give clinical advice", diagnosis: "diagnose", prescribing: "prescribe",
  send_without_approval: "send anything without approval", delete_records: "delete records", change_consent: "change consent",
};
/** Display order of module categories; unknown categories follow in catalogue order. */
const CATEGORY_ORDER = ["Engagement", "Operations", "Insights", "Automation", "Platform"];

export default function ModulesPage() {
  const orgId = useOrganisationId();
  const workspace = useWorkspace(orgId);
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (!orgId) return;
    api<Access>(`/organisations/${orgId}/access`).then((a) => setCanManage(a.permissions.includes("settings.manage"))).catch(() => setCanManage(false));
  }, [orgId]);

  async function run(key: string, path: string, init: RequestInit, done: string) {
    setBusy(key); setError(""); setNotice("");
    try {
      await api(`/organisations/${orgId}/workspace${path}`, init);
      setNotice(done);
      window.dispatchEvent(new Event(WORKSPACE_CHANGED));
    } catch (e) { setError(e instanceof Error ? e.message : "That change could not be made"); }
    finally { setBusy(""); }
  }

  const toggle = (m: WorkspaceModule) => {
    const enable = m.status !== "ENABLED" && m.status !== "REQUESTED";
    void run(m.key, `/modules/${m.key}`, { method: "PATCH", body: JSON.stringify({ enabled: enable }) },
      !enable ? `${m.name} switched off` : m.availability === "AVAILABLE" ? `${m.name} switched on` : `We've noted your interest in ${m.name}`);
  };
  const decide = (w: WorkspaceWorkflow, action: "approve" | "dismiss") =>
    void run(w.id, `/workflows/${w.id}/${action}`, { method: "POST" }, action === "approve" ? `${w.name} is now running` : `${w.name} set aside`);

  const modules = workspace?.modules ?? [];
  const byKey = new Map(modules.map((m) => [m.key, m]));
  const nameOf = (key: string) => byKey.get(key)?.name ?? key;
  const core = modules.filter((m) => m.core);
  const optional = modules.filter((m) => !m.core && m.availability !== "RETIRED");
  const categories = [...new Set(optional.map((m) => m.category))].sort((a, b) => (CATEGORY_ORDER.indexOf(a) + 1 || 99) - (CATEGORY_ORDER.indexOf(b) + 1 || 99));
  const isOn = (m: WorkspaceModule) => !workspace?.templated || m.status === "ENABLED";
  const available = optional.filter((m) => m.availability === "AVAILABLE");
  const onCount = available.filter(isOn).length;
  const automations = workspace?.workflows.filter((w) => w.kind === "AUTOMATION") ?? [];
  const agents = workspace?.workflows.filter((w) => w.kind === "AI_AGENT") ?? [];
  const pending = automations.filter((w) => w.status === "PENDING_APPROVAL");

  return <AppShell section="Modules">
    <div className="page-head"><div><h1>Modules</h1>
      <p>{workspace?.profile ? <>Set up from the <strong>{workspace.profile.template.name}</strong> template, version {workspace.profile.templateVersion.version}. Switch modules on or off as your business changes.</> : "The parts of Zyva Connect your workspace uses."}</p></div>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
    {notice && <div className="form-message success" role="status" style={{ marginBottom: 16 }}>{notice}</div>}
    {!workspace ? <div className="panel" role="status"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div> : <>

      <div className="metric-grid">
        <div className="metric-card"><span className="metric-label">Modules on</span><strong className="metric-value">{onCount} <span className="metric-of">of {available.length}</span></strong><span className="metric-note">{core.length} more always included</span></div>
        <div className="metric-card"><span className="metric-label">Waiting for approval</span><strong className="metric-value">{pending.length}</strong><span className="metric-note">{pending.length ? "Workflows from your template" : "Nothing to review"}</span></div>
        <div className="metric-card"><span className="metric-label">Coming soon</span><strong className="metric-value">{optional.filter((m) => m.availability === "COMING_SOON").length}</strong><span className="metric-note">{optional.filter((m) => m.status === "REQUESTED").length} requested by you</span></div>
      </div>

      {!workspace.templated && <div className="form-message info" style={{ marginBottom: 16 }}>This workspace was set up before business templates, so it keeps every feature it had. Contact Zyva Connect support to change what&apos;s available.</div>}

      {workspace.templated && automations.length + agents.length > 0 && <section className="panel flush" style={{ marginBottom: 16 }}>
        <div className="panel-heading padded"><div><div className="panel-title">Workflows from your template</div><div className="panel-description">Nothing runs until you approve it. Approved workflows appear under <Link className="customer-link" href="/settings/automation">Automation</Link>, where you can edit or pause them.</div></div></div>
        <ul className="workflow-list">
          {automations.map((w) => { const mod = byKey.get(w.moduleKey); const blocked = mod?.status !== "ENABLED"; return <li key={w.id} className={w.status === "PENDING_APPROVAL" ? "pending" : ""}>
            <span className="field-icon"><Zap size={15} /></span>
            <span className="plain-main"><span className="plain-title">{w.name} <StatusBadge status={w.status} /></span><span className="plain-meta">{w.description}</span>{w.status === "PENDING_APPROVAL" && blocked && <span className="workflow-needs">Needs {nameOf(w.moduleKey)} switched on</span>}</span>
            {canManage && w.status === "PENDING_APPROVAL" && <span className="workflow-actions">
              <button className="button secondary compact" disabled={busy === w.id} onClick={() => decide(w, "dismiss")}><X size={14} /> Not now</button>
              <button className="button compact" disabled={busy === w.id || blocked} onClick={() => decide(w, "approve")}><Check size={14} /> Approve</button>
            </span>}
          </li>; })}
          {agents.map((w) => { const never = (w.definition?.forbidden ?? []).map((f) => FORBIDDEN_LABELS[f]).filter(Boolean); return <li key={w.id}>
            <span className="field-icon"><Bot size={15} /></span>
            <span className="plain-main"><span className="plain-title">{w.name} <span className="badge amber">Coming soon</span></span><span className="plain-meta">{w.description}</span>{never.length > 0 && <span className="workflow-never">Never will: {never.join(", ")}</span>}</span>
          </li>; })}
        </ul>
      </section>}

      <section className="module-section">
        <h2 className="module-section-title">Modules you can switch</h2>
        <div className="module-grid">{categories.flatMap((cat) => optional.filter((m) => m.category === cat)).map((m) => {
          const on = isOn(m), requested = m.status === "REQUESTED", soon = m.availability === "COMING_SOON";
          const usedBy = optional.filter((x) => x.dependencies.includes(m.key) && isOn(x) && x.availability === "AVAILABLE");
          const missing = m.dependencies.filter((d) => { const dep = byKey.get(d); return dep && !dep.core && !isOn(dep); });
          return <article key={m.key} className={`module-card ${on && !soon ? "on" : ""} ${soon ? "soon" : ""}`}>
            <div className="module-card-head">
              <span className="module-icon"><CatalogIcon name={m.icon} size={18} /></span>
              <Control m={m} on={on} soon={soon} requested={requested} canManage={canManage && workspace.templated} busy={busy === m.key} blockedOff={usedBy.length > 0} blockedOn={missing.length > 0} onToggle={() => toggle(m)} />
            </div>
            <h3>{m.name}<span className="module-cat">{m.category}</span></h3>
            <p>{m.description}</p>
            <div className="module-foot">
              {soon ? <span className="badge amber">{requested ? <><Sparkles size={11} /> Requested</> : "Coming soon"}</span>
                : !m.inPlan ? <span className="badge amber" title="Ask Zyva support to add it to your subscription">Not in your plan</span>
                : <span className={`module-state ${on ? "on" : ""}`}><span className="dot" />{on ? "On" : "Off"}</span>}
              {m.dependencies.length > 0 && <span className={`module-deps ${missing.length ? "warn" : ""}`}>Needs {m.dependencies.map(nameOf).join(", ")}</span>}
              {usedBy.length > 0 && on && <span className="module-deps">Used by {usedBy.map((x) => x.name).join(", ")}</span>}
            </div>
          </article>;
        })}</div>
      </section>

      {core.length > 0 && <section className="module-section">
        <h2 className="module-section-title">Always included</h2>
        <ul className="core-list">{core.map((m) => <li key={m.key} title={m.description}><CatalogIcon name={m.icon} size={15} /><span>{m.name}</span><Lock size={12} aria-label="Always on" /></li>)}</ul>
      </section>}
    </>}
  </AppShell>;
}

function Control({ m, on, soon, requested, canManage, busy, blockedOff, blockedOn, onToggle }: { m: WorkspaceModule; on: boolean; soon: boolean; requested: boolean; canManage: boolean; busy: boolean; blockedOff: boolean; blockedOn: boolean; onToggle: () => void }) {
  if (!canManage) return null;
  if (soon) return <button className="button secondary compact" disabled={busy} onClick={onToggle}>{requested ? "Withdraw" : "Request"}</button>;
  if (!m.inPlan && !on) return null;
  return <span className="switch" title={on && blockedOff ? "Other modules use this one: switch them off first" : !on && blockedOn ? "Switch on the modules it needs first" : undefined}>
    <input type="checkbox" checked={on} disabled={busy || (on && blockedOff) || (!on && blockedOn)} onChange={onToggle} aria-label={`${m.name}: ${on ? "on" : "off"}`} /><span aria-hidden="true" />
  </span>;
}

function StatusBadge({ status }: { status: WorkspaceWorkflow["status"] }) {
  const map = { PENDING_APPROVAL: ["amber", "Waiting for approval"], ACTIVE: ["green", "Running"], DISMISSED: ["", "Set aside"], UNAVAILABLE: ["amber", "Coming soon"] } as const;
  const [tone, label] = map[status];
  return <span className={`badge ${tone}`}>{label}</span>;
}
