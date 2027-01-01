"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CopyCheck, Download, FileUp, Search, UserRoundPlus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { CustomFieldInputs, type FieldDef, type FieldValues } from "@/components/custom-fields";
import { api, apiDownload } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Customer = { id: string; fullName: string; phone: string | null; email: string | null; city: string | null; source: string | null; status: string; createdAt: string };
type Page<T> = { data: T[]; nextCursor: string | null };

export default function CustomersPage() {
  const orgId = useOrganisationId();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ fullName: "", phone: "", email: "", city: "", companyName: "", source: "Manual entry" });
  const [fieldDefs, setFieldDefs] = useState<FieldDef[]>([]);
  const [fieldValues, setFieldValues] = useState<FieldValues>({});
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

  const load = useCallback(async () => {
    if (!orgId) return;
    setError("");
    try {
      const result = await api<Page<Customer>>(`/organisations/${orgId}/customers?limit=100${search ? `&q=${encodeURIComponent(search)}` : ""}`);
      setCustomers(result.data);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load customers"); }
  }, [orgId, search]);
  useEffect(() => { void load(); }, [load]);

  const [exporting, setExporting] = useState(false);
  async function exportCsv() {
    setExporting(true); setError("");
    try { await apiDownload(`/organisations/${orgId}/customers/export`, "zyva-customers.csv"); }
    catch (e) { setError(e instanceof Error ? e.message : "Export failed"); }
    finally { setExporting(false); }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      await api(`/organisations/${orgId}/customers`, { method: "POST", body: JSON.stringify({ ...form, phone: form.phone || null, email: form.email || null, city: form.city || null, companyName: form.companyName || null, customFields: fieldValues }) }); setFieldValues({});
      setForm({ fullName: "", phone: "", email: "", city: "", companyName: "", source: "Manual entry" }); setShowForm(false); await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to add customer"); }
    finally { setBusy(false); }
  }

  return <AppShell section="Customers">
    <div className="page-head"><div><div className="eyebrow">Customer relationships</div><h1>Customers</h1><p className="subhead">Keep contact details and enquiry context together. Avoid entering medical or treatment information.</p></div><div className="form-actions" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
      <Link className="button secondary" href="/customers/duplicates"><CopyCheck size={15} /> Duplicates</Link>
      <Link className="button secondary" href="/customers/import"><FileUp size={15} /> Import</Link>
      <button className="button secondary" disabled={exporting} onClick={() => void exportCsv()}><Download size={15} /> {exporting ? "Exporting…" : "Export"}</button>
      <button className="button" onClick={() => setShowForm((value) => !value)}><UserRoundPlus size={15} /> Add customer</button>
    </div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {showForm && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title" style={{ marginBottom: 16 }}>New customer</div><form onSubmit={create} className="form-grid">
      <Field label="Full name" value={form.fullName} required onChange={(value) => setForm({ ...form, fullName: value })} />
      <Field label="Phone" value={form.phone} onChange={(value) => setForm({ ...form, phone: value })} />
      <Field label="Email" value={form.email} type="email" onChange={(value) => setForm({ ...form, email: value })} />
      <Field label="City" value={form.city} onChange={(value) => setForm({ ...form, city: value })} />
      <Field label="Company (optional)" value={form.companyName} onChange={(value) => setForm({ ...form, companyName: value })} />
      <CustomFieldInputs defs={fieldDefs} values={fieldValues} onChange={setFieldValues} />
      <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Save customer"}</button><button type="button" className="button secondary" onClick={() => setShowForm(false)}>Cancel</button></div>
      <p className="form-hint">A new enquiry does not automatically mean the customer has consented to marketing.</p>
    </form></div>}
    <div className="panel">
      <form className="searchbar" onSubmit={(e) => { e.preventDefault(); setSearch(query.trim()); }}><Search size={16} color="var(--faint)" /><input aria-label="Search customers" placeholder="Search by name, phone, or email" value={query} onChange={(e) => setQuery(e.target.value)} /><button className="button secondary">Search</button></form>
      {customers.length ? <div className="table-wrap"><table><thead><tr><th>Customer</th><th>Source</th><th>City</th><th>Status</th><th>Added</th></tr></thead><tbody>{customers.map((customer) => <tr key={customer.id}><td><div className="person-cell"><span className="person-dot">{customer.fullName.split(" ").map((part) => part[0]).slice(0, 2).join("").toUpperCase()}</span><span><Link href={`/customers/view?id=${encodeURIComponent(customer.id)}`} className="person-name customer-link">{customer.fullName}</Link><span className="person-meta" style={{ display: "block" }}>{customer.phone || customer.email || "No contact method"}</span></span></div></td><td>{customer.source || "—"}</td><td>{customer.city || "—"}</td><td><span className="badge green">{customer.status.toLowerCase()}</span></td><td>{new Date(customer.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</td></tr>)}</tbody></table></div> : <div className="empty"><div className="empty-icon"><UserRoundPlus size={17} /></div><strong>{search ? "No matching customers" : "Your directory is ready"}</strong><p>{search ? "Try a different name, phone number, or email." : "Add a customer to start keeping enquiry details and follow-up context in one place."}</p>{!search && <button className="button secondary" onClick={() => setShowForm(true)}>Add your first customer</button>}</div>}
      <div className="table-foot">{customers.length} {customers.length === 1 ? "record" : "records"} shown</div>
    </div>
  </AppShell>;
}

function Field({ label, value, onChange, required = false, type = "text" }: { label: string; value: string; onChange: (value: string) => void; required?: boolean; type?: string }) {
  const id = label.toLowerCase().replaceAll(" ", "-");
  return <div className="field"><label htmlFor={id}>{label}{required ? " *" : ""}</label><input id={id} type={type} value={value} required={required} onChange={(e) => onChange(e.target.value)} /></div>;
}
