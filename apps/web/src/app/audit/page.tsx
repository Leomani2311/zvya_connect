"use client";

import { useCallback, useEffect, useState } from "react";
import { ScrollText } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Entry = { id: string; action: string; objectType: string; objectId: string | null; metadata: Record<string, unknown> | null; createdAt: string; actor: { fullName: string; email: string } | null };
type Page = { data: Entry[]; nextCursor: string | null };

const AREAS = [["", "All activity"], ["auth", "Sign-ins & security"], ["customer", "Customers"], ["lead", "Leads"], ["task", "Follow-ups"], ["consent", "Consent"], ["branch", "Branches"], ["organisation", "Settings"]] as const;

function describe(meta: Entry["metadata"]) {
  if (!meta) return "";
  return Object.entries(meta).map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`).join(" · ");
}

export default function AuditPage() {
  const orgId = useOrganisationId();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [area, setArea] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (after?: string) => {
    if (!orgId) return;
    setLoading(true); setError("");
    try {
      const page = await api<Page>(`/organisations/${orgId}/audit-logs?limit=50${area ? `&action=${area}.` : ""}${after ? `&cursor=${after}` : ""}`);
      setEntries((previous) => after ? [...previous, ...page.data] : page.data); setCursor(page.nextCursor);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load the audit log"); }
    finally { setLoading(false); }
  }, [orgId, area]);
  useEffect(() => { void load(); }, [load]);

  return <AppShell section="Audit log">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Audit log</h1><p className="subhead">Every change in this workspace: who did it and when. Entries cannot be edited or deleted. Customer details are not stored here, only which fields changed.</p></div>
      <select className="select-control" aria-label="Filter activity" value={area} onChange={(e) => setArea(e.target.value)}>{AREAS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    <section className="panel">
      {entries.length ? <div className="table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead><tbody>
        {entries.map((e) => <tr key={e.id}>
          <td>{new Date(e.createdAt).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</td>
          <td>{e.actor?.fullName ?? <span className="muted">System / website form</span>}</td>
          <td><span className="badge">{e.action}</span></td>
          <td style={{ whiteSpace: "normal", color: "var(--text)" }}>{describe(e.metadata)}</td>
        </tr>)}
      </tbody></table></div> : !loading && <div className="empty"><div className="empty-icon"><ScrollText size={17} /></div><strong>No activity yet</strong><p>Changes made from now on will appear here.</p></div>}
      {cursor && <button className="button secondary" style={{ marginTop: 12 }} disabled={loading} onClick={() => void load(cursor)}>{loading ? "Loading…" : "Load older"}</button>}
    </section>
  </AppShell>;
}
