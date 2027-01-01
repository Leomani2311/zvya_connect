"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CopyCheck, Download, FileUp, UserRoundPlus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CustomFieldInputs, type FieldDef, type FieldValues } from "@/components/custom-fields";
import { SidePanel } from "@/components/knowledge-items";
import { api, apiDownload } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Customer = { id: string; fullName: string; phone: string | null; email: string | null; city: string | null; companyName?: string | null; source: string | null; status: "PROSPECT" | "ACTIVE" | "INACTIVE"; createdAt: string };
type Page<T> = { data: T[]; nextCursor: string | null };
const STATUS = { PROSPECT: ["Prospect", ""], ACTIVE: ["Active", "green"], INACTIVE: ["Inactive", "grey"] } as const;
const FILTERS = [["", "All"], ["PROSPECT", "Prospects"], ["ACTIVE", "Active"], ["INACTIVE", "Inactive"]] as const;
const initials = (name: string) => name.split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase();

export default function CustomersPage() {
  const orgId = useOrganisationId();
  const router = useRouter();
  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [fieldDefs, setFieldDefs] = useState<FieldDef[]>([]);
  useEffect(() => { if (orgId) api<FieldDef[]>(`/organisations/${orgId}/custom-fields?entity=CUSTOMER`).then(setFieldDefs).catch(() => undefined); }, [orgId]);
  // The global search in the top bar opens /customers?q=… or, when already here, sends a zyva:search event.
  useEffect(() => {
    const apply = (term: string) => { setQuery(term); setSearch(term); };
    const initial = new URLSearchParams(window.location.search).get("q");
    if (initial) apply(initial.trim());
    const onSearch = (event: Event) => apply((event as CustomEvent<string>).detail);
    window.addEventListener("zyva:search", onSearch);
    return () => window.removeEventListener("zyva:search", onSearch);
  }, []);
  // Search as you type, after a short pause.
  useEffect(() => { const t = setTimeout(() => setSearch(query.trim()), 300); return () => clearTimeout(t); }, [query]);

  const url = useCallback((cursor?: string) => `/organisations/${orgId}/customers?limit=50${search ? `&q=${encodeURIComponent(search)}` : ""}${status ? `&status=${status}` : ""}${cursor ? `&cursor=${cursor}` : ""}`, [orgId, search, status]);
  const load = useCallback(async () => {
    if (!orgId) return;
    setError("");
    try { const r = await api<Page<Customer>>(url()); setCustomers(r.data); setNextCursor(r.nextCursor); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load customers"); setCustomers([]); }
  }, [orgId, url]);
  useEffect(() => { void load(); }, [load]);
  async function more() {
    if (!nextCursor) return;
    try { const r = await api<Page<Customer>>(url(nextCursor)); setCustomers((c) => [...(c ?? []), ...r.data]); setNextCursor(r.nextCursor); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load more"); }
  }
  async function exportCsv() {
    setExporting(true); setError("");
    try { await apiDownload(`/organisations/${orgId}/customers/export`, "zyva-customers.csv"); }
    catch (e) { setError(e instanceof Error ? e.message : "Export failed"); } finally { setExporting(false); }
  }
  const open = (id: string) => router.push(`/customers/view?id=${encodeURIComponent(id)}`);

  return <AppShell section="Customers">
    <div className="page-head">
      <div><h1>Customers</h1><p>Everyone who has enquired or bought, with their contact details and history in one place.</p></div>
      <div className="form-actions" style={{ margin: 0 }}>
        <Link className="button secondary" href="/customers/import"><FileUp size={15} /> Import</Link>
        <button className="button secondary" disabled={exporting} onClick={() => void exportCsv()}><Download size={15} /> {exporting ? "Exporting…" : "Export"}</button>
        <button className="button" onClick={() => setAdding(true)}><UserRoundPlus size={15} /> Add customer</button>
      </div>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    <div className="toolbar">
      <input className="toolbar-search" type="search" aria-label="Search customers" placeholder="Search by name, phone or email" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="segmented" role="group" aria-label="Status">{FILTERS.map(([v, l]) => <button key={v} type="button" aria-pressed={status === v} onClick={() => setStatus(v)}>{l}</button>)}</div>
      <span className="toolbar-spacer" />
      <Link href="/customers/duplicates" className="toolbar-link"><CopyCheck size={14} /> Find duplicates</Link>
    </div>

    <div className="panel flush">
      {customers === null ? <div className="table-skeleton" role="status" aria-label="Loading customers">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton" style={{ height: 14, width: `${90 - i * 6}%` }} />)}</div>
      : customers.length ? <div className="table-wrap"><table><thead><tr><th>Customer</th><th>Company</th><th>Source</th><th>City</th><th>Status</th><th>Added</th></tr></thead><tbody>
        {customers.map((c) => <tr key={c.id} className="clickable" onClick={() => open(c.id)}>
          <td><div className="person-cell"><span className="mini-avatar">{initials(c.fullName)}</span><span>
            <Link href={`/customers/view?id=${encodeURIComponent(c.id)}`} className="person-name customer-link" onClick={(e) => e.stopPropagation()}>{c.fullName}</Link>
            <span className="person-meta" style={{ display: "block" }}>{c.phone || c.email || "No contact details"}</span></span></div></td>
          <td>{c.companyName || <span className="muted">—</span>}</td>
          <td>{c.source || <span className="muted">—</span>}</td>
          <td>{c.city || <span className="muted">—</span>}</td>
          <td><span className={`badge ${STATUS[c.status]?.[1] ?? ""}`}>{STATUS[c.status]?.[0] ?? c.status}</span></td>
          <td className="muted">{new Date(c.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</td>
        </tr>)}
      </tbody></table></div>
      : <div className="empty"><div className="empty-icon"><UserRoundPlus size={18} /></div><strong>{search || status ? "No matching customers" : "No customers yet"}</strong>
        <p>{search || status ? "Try another name, phone number or email, or a different status." : "Add a customer, import a spreadsheet, or capture an enquiry to get started."}</p>
        {!search && !status && <button className="button secondary" onClick={() => setAdding(true)}>Add your first customer</button>}</div>}
      {customers && customers.length > 0 && <div className="table-foot"><span>{customers.length} shown</span>{nextCursor && <button type="button" className="button secondary compact" onClick={() => void more()}>Load more</button>}</div>}
    </div>

    {adding && <AddCustomer organisationId={orgId} fieldDefs={fieldDefs} onClose={() => setAdding(false)} onSaved={async () => { setAdding(false); await load(); }} />}
  </AppShell>;
}

function AddCustomer({ organisationId, fieldDefs, onClose, onSaved }: { organisationId: string; fieldDefs: FieldDef[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const [form, setForm] = useState({ fullName: "", phone: "", email: "", city: "", companyName: "", source: "Manual entry" });
  const [values, setValues] = useState<FieldValues>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      await api(`/organisations/${organisationId}/customers`, { method: "POST", body: JSON.stringify({ ...form, phone: form.phone || null, email: form.email || null, city: form.city || null, companyName: form.companyName || null, customFields: values }) });
      await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to add customer"); } finally { setBusy(false); }
  }
  return <SidePanel title="Add customer" onClose={onClose}><form className="side-panel-body" onSubmit={submit}>
    {error && <div className="error-box" role="alert">{error}</div>}
    <div className="field"><label htmlFor="c-name">Full name</label><input id="c-name" required maxLength={180} value={form.fullName} onChange={set("fullName")} /></div>
    <div className="field-row">
      <div className="field"><label htmlFor="c-phone">Phone</label><input id="c-phone" type="tel" value={form.phone} onChange={set("phone")} /></div>
      <div className="field"><label htmlFor="c-email">Email</label><input id="c-email" type="email" value={form.email} onChange={set("email")} /></div>
    </div>
    <div className="field-row">
      <div className="field"><label htmlFor="c-city">City</label><input id="c-city" value={form.city} onChange={set("city")} /></div>
      <div className="field"><label htmlFor="c-company">Company</label><input id="c-company" value={form.companyName} onChange={set("companyName")} /></div>
    </div>
    <CustomFieldInputs defs={fieldDefs} values={values} onChange={setValues} />
    <p className="form-hint">Adding someone doesn&apos;t mean they&apos;ve agreed to marketing messages. Record consent on their profile.</p>
    <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Save customer"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
  </form></SidePanel>;
}
