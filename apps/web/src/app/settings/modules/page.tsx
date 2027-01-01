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
      !enable ? `${m.name} switched off.` : m.availability === "AVAILABLE" ? `${m.name} switched on.` : `We've noted your interest in ${m.name}.`);
  };
  const decide = (w: WorkspaceWorkflow, action: "approve" | "dismiss") =>
    void run(w.id, `/workflows/${w.id}/${action}`, { method: "POST" }, action === "approve" ? `${w.name} is now running.` : `${w.name} set aside.`);

  const groups = workspace ? [
    { title: "Included in every workspace", list: workspace.modules.filter((m) => m.core) },
    { title: "Modules", list: workspace.modules.filter((m) => !m.core && m.availability === "AVAILABLE") },
    { title: "Coming soon", list: workspace.modules.filter((m) => !m.core && m.availability === "COMING_SOON") },
  ] : [];
  const nameOf = (key: string) => workspace?.modules.find((m) => m.key === key)?.name ?? key;
  const automations = workspace?.workflows.filter((w) => w.kind === "AUTOMATION") ?? [];
  const agents = workspace?.workflows.filter((w) => w.kind === "AI_AGENT") ?? [];

  return <AppShell section="Modules">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Modules</h1>
      <p className="subhead">{workspace?.profile ? <>Set up from the <strong>{workspace.profile.template.name}</strong> template (version {workspace.profile.templateVersion.version}). Switch modules on or off as your business changes.</> : "The parts of Zyva Connect your workspace uses."}</p></div>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {workspace && !workspace.templated && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title">Every module is on</div><p className="panel-description">This workspace was set up before business templates, so it keeps every feature it had. Contact Zyva Connect support to change what's available.</p></div>}
    {!workspace && <div className="panel" role="status">Loading modules…</div>}

    {workspace?.templated && automations.length + agents.length > 0 && <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-heading"><div><div className="panel-title">Workflows from your template</div><div className="panel-description">Nothing runs until you approve it. Approved workflows appear under <Link className="text-link" href="/settings/automation">Automation</Link>, where you can edit or pause them.</div></div></div>
      <div className="mod-list">
        {automations.map((w) => <div key={w.id} className="mod-row">
          <span className="onb-option-icon"><Zap size={16} /></span>
          <span className="onb-option-text"><strong>{w.name}<StatusBadge status={w.status} /></strong><small>{w.description}</small></span>
          {canManage && w.status === "PENDING_APPROVAL" && <span className="mod-actions">
            <button className="button secondary" disabled={busy === w.id} onClick={() => decide(w, "dismiss")}><X size={14} /> Not now</button>
            <button className="button" disabled={busy === w.id || workspace.modules.find((m) => m.key === w.moduleKey)?.status !== "ENABLED"} title={workspace.modules.find((m) => m.key === w.moduleKey)?.status !== "ENABLED" ? `Switch on ${nameOf(w.moduleKey)} first` : undefined} onClick={() => decide(w, "approve")}><Check size={14} /> Approve</button>
          </span>}
        </div>)}
        {agents.map((w) => {
          const never = (w.definition?.forbidden ?? []).map((f) => FORBIDDEN_LABELS[f]).filter(Boolean);
          return <div key={w.id} className="mod-row">
            <span className="onb-option-icon"><Bot size={16} /></span>
            <span className="onb-option-text"><strong>{w.name}<span className="badge amber">Coming soon</span></strong><small>{w.description}</small>{never.length > 0 && <small className="onb-never">Never will: {never.join(", ")}.</small>}</span>
          </div>;
        })}
      </div>
    </section>}

    {groups.map((g) => g.list.length > 0 && <section key={g.title} className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-heading"><div className="panel-title">{g.title}</div></div>
      <div className="mod-list">{g.list.map((m) => {
        const on = m.status === "ENABLED";
        const requested = m.status === "REQUESTED";
        return <div key={m.key} className="mod-row">
          <span className="onb-option-icon"><CatalogIcon name={m.icon} size={16} /></span>
          <span className="onb-option-text"><strong>{m.name}{requested && <span className="badge amber"><Sparkles size={11} /> Requested</span>}</strong><small>{m.description}{m.dependencies.length > 0 && ` Needs ${m.dependencies.map(nameOf).join(", ")}.`}</small></span>
          {m.core ? <Lock size={14} className="onb-lock" aria-label="Always on" />
            : workspace?.templated && canManage
              ? m.availability === "AVAILABLE" && !m.inPlan && !on
                ? <span className="badge amber" title="Ask Zyva support to add it to your subscription">Not in your plan</span>
              : m.availability === "AVAILABLE"
                ? <input type="checkbox" className="onb-switch" checked={on} disabled={busy === m.key} onChange={() => toggle(m)} aria-label={`${m.name} ${on ? "on" : "off"}`} />
                : <button className="button secondary" disabled={busy === m.key} onClick={() => toggle(m)}>{requested ? "Withdraw" : "Request"}</button>
              : <span className={`badge ${on && m.inPlan ? "green" : !m.inPlan ? "amber" : ""}`}>{!m.inPlan ? "Not in your plan" : on ? "On" : requested ? "Requested" : "Off"}</span>}
        </div>;
      })}</div>
    </section>)}
  </AppShell>;
}

function StatusBadge({ status }: { status: WorkspaceWorkflow["status"] }) {
  const map = { PENDING_APPROVAL: ["amber", "Waiting for approval"], ACTIVE: ["green", "Running"], DISMISSED: ["", "Set aside"], UNAVAILABLE: ["amber", "Coming soon"] } as const;
  const [tone, label] = map[status];
  return <span className={`badge ${tone}`}>{label}</span>;
}
