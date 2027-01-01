"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronRight, ScrollText } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Entry = { id: string; action: string; objectType: string; objectId: string | null; metadata: Record<string, unknown> | null; createdAt: string; actor: { id: string; fullName: string; email: string } | null };
type Page = { data: Entry[]; nextCursor: string | null };
type Member = { userId: string; fullName: string };

/** Areas are action prefixes (the API filters with startsWith). */
const AREAS = [
  ["", "All"], ["auth.", "Sign-ins and security"], ["customer.", "Customers"], ["lead", "Leads"], ["task.", "Follow-ups"], ["appointment.", "Appointments"],
  ["consent.", "Consent"], ["campaign.", "Campaigns"], ["template.", "Templates"], ["team.", "Team"], ["organisation.", "Settings"],
] as const;

/** Plain-language phrases for actions; anything else is derived from its key. */
const PHRASES: Record<string, string> = {
  "auth.login": "signed in", "auth.locked": "was locked out after failed sign-ins", "auth.password_changed": "changed their password", "auth.password_reset": "reset their password",
  "auth.mfa_enabled": "turned on two-step sign-in", "auth.mfa_disabled": "turned off two-step sign-in", "auth.session_revoked": "signed out a session", "auth.sessions_revoked": "signed out all sessions",
  "customer.created": "added a customer", "customer.updated": "updated a customer", "customer.deleted": "deleted a customer", "customer.merged": "merged two customers", "customer.imported": "imported customers", "customer.exported": "exported customers",
  "lead.created": "added a lead", "lead.updated": "updated a lead", "lead.captured": "received an enquiry from the website form",
  "task.created": "added a follow-up", "task.updated": "updated a follow-up", "appointment.created": "booked an appointment",
  "consent.granted": "recorded consent", "consent.withdrawn": "recorded a consent withdrawal",
  "campaign.started": "started a campaign", "template.published": "published a template", "template.created": "created a template",
  "team.member_invited": "invited a team member", "team.member_removed": "removed a team member", "team.member_updated": "changed a team member's access",
  "organisation.settings_updated": "changed workspace settings", "organisation.logo_updated": "changed the logo",
  "pipeline.created": "created a pipeline", "stage.deleted": "deleted a stage", "lead_source.renamed": "renamed a lead source",
  "api_key.created": "created an API key", "api_key.revoked": "revoked an API key", "webhook.created": "added a webhook", "webhook.deleted": "deleted a webhook",
  "channel.configured": "set up a messaging channel", "report.insights_requested": "asked for report insights", "spend.set": "recorded ad spend",
  "prospect.converted": "turned a prospect into a lead", "workflow.approved": "approved a workflow", "automation.created": "added an automation rule", "feedback.answered": "received customer feedback", "automation.ran": "ran an automation rule",
};
/** Unlisted actions read verb first: "team.shift_updated" → "updated team shift". */
const phrase = (action: string) => {
  if (PHRASES[action]) return PHRASES[action];
  const words = action.replace(".", " ").replace(/_/g, " ").split(" ");
  const verb = words.findLastIndex((w) => /ed$/.test(w));
  return verb > 0 ? [words[verb], ...words.filter((_, i) => i !== verb)].join(" ") : words.join(" ");
};
const tone = (action: string) => /deleted|removed|revoked|withdrawn|locked|disabled/.test(action) ? "red" : /created|added|granted|published|enabled|captured/.test(action) ? "green" : "";
const initials = (name: string) => name.split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase();
const dayLabel = (iso: string) => {
  const d = new Date(iso), today = new Date(); const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
};
const value = (v: unknown): string => Array.isArray(v) ? v.map(value).join(", ") : v && typeof v === "object" ? JSON.stringify(v) : String(v);
const label = (k: string) => k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export default function AuditPage() {
  const orgId = useOrganisationId();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [area, setArea] = useState("");
  const [person, setPerson] = useState("");
  const [hideSignIns, setHideSignIns] = useState(false);
  const [members, setMembers] = useState<Member[]>([]);
  const [open, setOpen] = useState<string>("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => { if (orgId) api<{ members: Member[] }>(`/organisations/${orgId}/team`).then((t) => setMembers(t.members)).catch(() => setMembers([])); }, [orgId]);
  const load = useCallback(async (after?: string) => {
    if (!orgId) return;
    setLoading(true); setError("");
    try {
      const q = new URLSearchParams({ limit: "50", ...(area ? { action: area } : {}), ...(hideSignIns && area !== "auth." ? { exclude: "auth." } : {}), ...(person ? { actorUserId: person } : {}), ...(after ? { cursor: after } : {}) });
      const page = await api<Page>(`/organisations/${orgId}/audit-logs?${q}`);
      setEntries((previous) => after ? [...previous, ...page.data] : page.data); setCursor(page.nextCursor);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load the audit log"); }
    finally { setLoading(false); }
  }, [orgId, area, person, hideSignIns]);
  useEffect(() => { void load(); }, [load]);

  const groups: Array<[string, Entry[]]> = [];
  for (const e of entries) { const d = dayLabel(e.createdAt); const last = groups.at(-1); if (last?.[0] === d) last[1].push(e); else groups.push([d, [e]]); }

  return <AppShell section="Audit log">
    <div className="page-head"><div><h1>Audit log</h1><p>Every change in this workspace: who did it and when. Entries can&apos;t be edited or deleted. Customer details aren&apos;t stored here, only which fields changed.</p></div>
      {members.length > 0 && <select className="select-control" aria-label="Person" value={person} onChange={(e) => setPerson(e.target.value)}><option value="">Everyone</option>{members.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}</select>}
    </div>
    <div className="audit-filters">
      <div className="chip-row" role="group" aria-label="Area">{AREAS.map(([k, l]) => <button key={k || "all"} type="button" className={`reason-chip ${area === k ? "on" : ""}`} aria-pressed={area === k} onClick={() => setArea(k)}>{l}</button>)}</div>
      {area !== "auth." && <label className="audit-hide"><span className="switch"><input type="checkbox" checked={hideSignIns} onChange={(e) => setHideSignIns(e.target.checked)} /><span aria-hidden="true" /></span>Hide sign-ins</label>}
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    <section className="panel flush">
      {loading && !entries.length ? <div style={{ padding: 20 }}><span className="skeleton" style={{ width: "50%", height: 14 }} /></div>
        : !entries.length ? <div className="empty"><div className="empty-icon"><ScrollText size={17} /></div><strong>{area || person || hideSignIns ? "Nothing matches these filters" : "No activity yet"}</strong><p>{area || person || hideSignIns ? "Try another area or person, or show sign-ins." : "Changes made from now on will appear here."}</p></div>
        : groups.map(([day, list]) => <div key={day} className="audit-day">
          <div className="audit-day-head">{day}</div>
          <ul className="audit-list">{list.map((e) => {
            const meta = e.metadata && Object.keys(e.metadata).length ? Object.entries(e.metadata) : [];
            const expanded = open === e.id;
            return <li key={e.id} className={expanded ? "open" : ""}>
              <button type="button" className="audit-row" aria-expanded={meta.length ? expanded : undefined} disabled={!meta.length && !e.objectId} onClick={() => setOpen(expanded ? "" : e.id)}>
                <span className={`audit-avatar ${e.actor ? "" : "system"}`} aria-hidden="true">{e.actor ? initials(e.actor.fullName) : "Z"}</span>
                <span className="audit-text"><strong>{e.actor?.fullName ?? "System"}</strong> {phrase(e.action)}</span>
                <span className={`audit-dot ${tone(e.action)}`} aria-hidden="true" />
                <time className="audit-time" dateTime={e.createdAt}>{new Date(e.createdAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</time>
                {(meta.length > 0 || e.objectId) && <ChevronRight size={14} className="audit-chevron" aria-hidden="true" />}
              </button>
              {expanded && <dl className="audit-detail">
                <div><dt>Action</dt><dd><code>{e.action}</code></dd></div>
                <div><dt>Record</dt><dd>{e.objectType}{e.objectId ? <> · <code>{e.objectId.slice(0, 8)}</code></> : null}</dd></div>
                {e.actor && <div><dt>By</dt><dd>{e.actor.fullName} · {e.actor.email}</dd></div>}
                {meta.map(([k, v]) => <div key={k}><dt>{label(k)}</dt><dd>{value(v)}</dd></div>)}
                <div><dt>Time</dt><dd>{new Date(e.createdAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "medium" })}</dd></div>
              </dl>}
            </li>;
          })}</ul>
        </div>)}
      {cursor && <div className="table-foot"><button className="button secondary" disabled={loading} onClick={() => void load(cursor)}>{loading ? "Loading…" : "Load older"}</button></div>}
    </section>
  </AppShell>;
}
