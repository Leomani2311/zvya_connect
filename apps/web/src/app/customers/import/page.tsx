"use client";

import { ChangeEvent, useState } from "react";
import Link from "next/link";
import { FileUp, Upload } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type RowResult = { row: number; status: "ready" | "invalid" | "duplicate_in_file" | "existing_customer"; fullName: string; messages: string[] };
type Preview = { summary: { total: number; ready: number; invalid: number; duplicate_in_file: number; existing_customer: number }; columns: Record<string, string>; rows: RowResult[] };

const STATUS_LABEL: Record<RowResult["status"], [string, string]> = {
  ready: ["Ready", "green"], invalid: ["Needs fixing", ""], duplicate_in_file: ["Repeated in file", "amber"], existing_customer: ["Already a customer", "amber"],
};
const TEMPLATE = "Name,Phone,Email,City,Source\nAarav Mehta,98765 43210,aarav@example.com,Bengaluru,Walk-in\n";

export default function ImportCustomersPage() {
  const orgId = useOrganisationId();
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [filter, setFilter] = useState<"all" | RowResult["status"]>("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<number | null>(null);

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    setPreview(null); setDone(null); setError("");
    if (!file) return;
    if (file.size > 3_000_000) { setError("File is larger than 3 MB. Split it into smaller files."); return; }
    setFileName(file.name);
    const text = await file.text();
    setCsv(text);
    await check(text);
  }

  async function check(text = csv) {
    setBusy(true); setError("");
    try { setPreview(await api<Preview>(`/organisations/${orgId}/customers/import/preview`, { method: "POST", body: JSON.stringify({ csv: text }) })); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not read the file"); }
    finally { setBusy(false); }
  }

  async function commit() {
    setBusy(true); setError("");
    try {
      const result = await api<{ created: number }>(`/organisations/${orgId}/customers/import`, { method: "POST", body: JSON.stringify({ csv }) });
      setDone(result.created); setPreview(null); setCsv(""); setFileName("");
    } catch (e) { setError(e instanceof Error ? e.message : "Import failed"); }
    finally { setBusy(false); }
  }

  const rows = preview?.rows.filter((r) => filter === "all" || r.status === filter) ?? [];
  return <AppShell section="Customers">
    <div className="page-head"><div><div className="eyebrow">Customers</div><h1>Import customers</h1><p className="subhead">Upload a CSV file. You will see every row checked before anything is saved. Existing customers and repeated rows are skipped, never overwritten.</p></div><Link className="button secondary" href="/customers">Back to customers</Link></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {done !== null && <div className="form-message success" role="status">Imported {done} {done === 1 ? "customer" : "customers"}. <Link href="/customers" className="customer-link" style={{ fontWeight: 700 }}>View customers</Link></div>}
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title" style={{ marginBottom: 10 }}>1. Choose a file</div>
      <p className="muted">Columns needed: <b>Name</b> plus <b>Phone</b> or <b>Email</b>. Optional: City, Source, Status. Up to 5,000 rows. Do not include medical details.</p>
      <div className="form-actions" style={{ marginTop: 12 }}>
        <label className="button" style={{ cursor: busy ? "wait" : "pointer" }}><FileUp size={15} /> {fileName || "Choose CSV file"}<input type="file" accept=".csv,text/csv" onChange={(e) => void choose(e)} disabled={busy} style={{ display: "none" }} /></label>
        <a className="button secondary" href={`data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE)}`} download="zyva-customer-template.csv">Download template</a>
      </div>
    </section>
    {preview && <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">2. Review</div><div className="panel-description">Matched columns: {Object.entries(preview.columns).map(([field, column]) => `${column} → ${field}`).join(", ")}</div></div></div>
      <div className="manage-stat-grid" style={{ gridTemplateColumns: "repeat(4,minmax(0,1fr))", marginBottom: 14 }}>
        {([["ready", "Ready to import"], ["invalid", "Need fixing"], ["duplicate_in_file", "Repeated in file"], ["existing_customer", "Already customers"]] as const).map(([key, label]) =>
          <button key={key} className="manage-stat" style={{ textAlign: "left", cursor: "pointer", outline: filter === key ? "2px solid var(--blue-500)" : undefined }} onClick={() => setFilter(filter === key ? "all" : key)}><span>{label}</span><strong>{preview.summary[key]}</strong></button>)}
      </div>
      <div className="table-wrap" style={{ maxHeight: 420 }}><table><thead><tr><th>Row</th><th>Name</th><th>Result</th><th>Details</th></tr></thead><tbody>
        {rows.slice(0, 500).map((r) => <tr key={r.row}><td>{r.row}</td><td>{r.fullName || "—"}</td><td><span className={`badge ${STATUS_LABEL[r.status][1]}`}>{STATUS_LABEL[r.status][0]}</span></td><td style={{ whiteSpace: "normal" }}>{r.messages.join("; ") || "—"}</td></tr>)}
      </tbody></table></div>
      {rows.length > 500 && <p className="public-note">Showing the first 500 of {rows.length} rows.</p>}
      <div className="form-actions" style={{ marginTop: 14 }}>
        <button className="button" disabled={busy || !preview.summary.ready} onClick={() => void commit()}><Upload size={15} /> {busy ? "Importing…" : `Import ${preview.summary.ready} ${preview.summary.ready === 1 ? "customer" : "customers"}`}</button>
        <span className="muted">Rows that are not ready are skipped. Fix them in your file and import it again.</span>
      </div>
    </section>}
  </AppShell>;
}
