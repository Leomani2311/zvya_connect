"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CopyCheck, GitMerge } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type DupCustomer = { id: string; fullName: string; phone: string | null; email: string | null; city: string | null; source: string | null; createdAt: string; leadCount: number };
type Group = { reason: string[]; customers: DupCustomer[] };

export default function DuplicatesPage() {
  const orgId = useOrganisationId();
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [keep, setKeep] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    try { const result = await api<Group[]>(`/organisations/${orgId}/customers/duplicates`); setGroups(result); setKeep({}); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load duplicates"); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  async function merge(index: number, group: Group) {
    const primaryId = keep[index] ?? group.customers[0]!.id;
    const duplicateIds = group.customers.map((c) => c.id).filter((id) => id !== primaryId);
    setBusy(index); setError(""); setMessage("");
    try {
      const result = await api<{ merged: number; leadsMoved: number }>(`/organisations/${orgId}/customers/merge`, { method: "POST", body: JSON.stringify({ primaryId, duplicateIds }) });
      setMessage(`Merged ${result.merged} duplicate${result.merged === 1 ? "" : "s"}; moved ${result.leadsMoved} lead${result.leadsMoved === 1 ? "" : "s"}.`);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Merge failed"); }
    finally { setBusy(null); }
  }

  return <AppShell section="Customers">
    <div className="page-head"><div><div className="eyebrow">Customers</div><h1>Duplicate review</h1><p className="subhead">Customers that share a phone number or email. Choose the record to keep; leads, follow-ups, consent history and tags from the others move onto it, and empty fields are filled in.</p></div><Link className="button secondary" href="/customers">Back to customers</Link></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {message && <div className="form-message success" role="status">{message}</div>}
    {groups === null ? <p className="muted">Checking for duplicates…</p> : !groups.length ? <div className="panel"><div className="empty"><div className="empty-icon"><CopyCheck size={17} /></div><strong>No duplicates found</strong><p>No two active customers share a phone number or email.</p></div></div> :
      groups.map((group, index) => <section className="panel" key={group.customers.map((c) => c.id).join()} style={{ marginBottom: 14 }}>
        <div className="panel-heading"><div><div className="panel-title">{group.customers.length} records</div><div className="panel-description">Same {group.reason.join(" and ")}</div></div>
          <button className="button" disabled={busy !== null} onClick={() => void merge(index, group)}><GitMerge size={15} /> {busy === index ? "Merging…" : "Merge into selected"}</button></div>
        <div className="table-wrap"><table><thead><tr><th>Keep</th><th>Name</th><th>Phone</th><th>Email</th><th>City</th><th>Leads</th><th>Added</th></tr></thead><tbody>
          {group.customers.map((c, i) => <tr key={c.id}>
            <td><input type="radio" name={`keep-${index}`} aria-label={`Keep ${c.fullName}`} checked={(keep[index] ?? group.customers[0]!.id) === c.id} onChange={() => setKeep({ ...keep, [index]: c.id })} /></td>
            <td><Link href={`/customers/view?id=${encodeURIComponent(c.id)}`} className="customer-link">{c.fullName}</Link>{i === 0 && <span className="badge" style={{ marginLeft: 6 }}>oldest</span>}</td>
            <td>{c.phone || "—"}</td><td>{c.email || "—"}</td><td>{c.city || "—"}</td><td>{c.leadCount}</td>
            <td>{new Date(c.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</td>
          </tr>)}
        </tbody></table></div>
      </section>)}
    <p className="public-note">Only owners and admins can merge. Merging cannot be undone from the app, but every merge is recorded in the audit log.</p>
  </AppShell>;
}
