"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, Plus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SettingsHeader } from "@/components/account-tabs";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";
import { selectOrganisation } from "@/lib/workspace";

type Perm = { key: string; group: string; label: string };
type Org = { membershipId: string; organisation: { id: string; name: string }; status: "ACTIVE" | "INVITED"; since: string; branch: string | null; role: string; roleName: string; adminAccess: "full" | "partial" | "none"; permissions: Perm[] };

const ACCESS = { full: { label: "Full admin access", tone: "green" }, partial: { label: "Some admin access", tone: "amber" }, none: { label: "No admin access", tone: "" } } as const;

/** Account settings › Organisations: every organisation the person belongs to, with their role and access. */
export default function MyOrganisationsPage() {
  const current = useOrganisationId();
  const [orgs, setOrgs] = useState<Org[] | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => { api<{ organisations: Org[] }>("/auth/me/organisations").then((r) => setOrgs(r.organisations)).catch((e) => setError(e instanceof Error ? e.message : "Unable to load your organisations")); }, []);

  return <AppShell section="Organisations">
    <SettingsHeader area="account" description="Every organisation you belong to, your role in each and what it lets you do. Roles are set by each organisation's owners and admins." />
    {error && <div className="error-box" role="alert">{error}</div>}
    {!orgs && !error && <div className="panel"><span className="skeleton" style={{ width: "50%", height: 14 }} /></div>}
    {orgs && <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">My organisations</div><div className="panel-description">{orgs.length} organisation{orgs.length === 1 ? "" : "s"}</div></div>
        <Link className="button secondary compact" href="/onboarding"><Plus size={14} aria-hidden="true" /> New organisation</Link></div>
      {!orgs.length ? <div className="empty"><strong>You don&apos;t belong to any organisation yet</strong><p>Create one, or accept an invitation from your email.</p></div>
        : <div className="org-list">{orgs.map((o) => {
          const here = o.organisation.id === current; const a = ACCESS[o.adminAccess]; const expanded = open === o.membershipId;
          const groups = [...new Set(o.permissions.map((p) => p.group))];
          return <div key={o.membershipId} className={`org-row ${here ? "here" : ""}`}>
            <div className="org-row-main">
              <span className="org-mark" aria-hidden="true">{o.organisation.name.slice(0, 2).toUpperCase()}</span>
              <div className="org-row-text">
                <div className="org-row-name">{o.organisation.name} {here && <span className="badge green"><Check size={11} /> Current</span>} {o.status === "INVITED" && <span className="badge amber">Invitation pending</span>}</div>
                <div className="org-row-meta">{o.roleName}{o.branch ? ` · ${o.branch}` : ""} · since {new Date(o.since).toLocaleDateString("en-IN", { month: "short", year: "numeric" })}</div>
              </div>
              <span className={`badge ${a.tone}`}>{a.label}</span>
              <button type="button" className="chip-button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : o.membershipId)}>{o.permissions.length} permission{o.permissions.length === 1 ? "" : "s"} <ChevronDown size={12} className={expanded ? "rot" : ""} /></button>
              {o.status === "ACTIVE" && !here && <button type="button" className="button secondary compact" onClick={() => selectOrganisation(o.organisation.id)}>Switch</button>}
            </div>
            {expanded && <div className="org-perms">
              {o.permissions.length ? groups.map((g) => <div key={g}><div className="org-perm-group">{g}</div><ul>{o.permissions.filter((p) => p.group === g).map((p) => <li key={p.key}><Check size={12} aria-hidden="true" /> {p.label}</li>)}</ul></div>)
                : <p className="muted">View only: you can see this organisation&apos;s records but not change them.</p>}
            </div>}
          </div>; })}</div>}
      {orgs.some((o) => o.status === "INVITED") && <p className="form-hint">To join an organisation with a pending invitation, open the link in the invitation email.</p>}
    </section>}
  </AppShell>;
}
