"use client";

import { useEffect, useState } from "react";
import { PlatformShell } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Entry = { key: string; type: "feature" | "capacity" | "allowance"; label: string; description: string; unit?: string; period?: string; enforced: boolean };

const GROUPS = [
  ["feature", "Features", "On or off for an organisation. Decided by the platform default, then the organisation's own switch, then its modules."],
  ["capacity", "Capacities", "How many an organisation may have at once. Set by its plan, plus any extra granted on its page."],
  ["allowance", "Monthly allowances", "How much an organisation may use each month."],
] as const;

export default function EntitlementsPage() {
  return <PlatformShell title="Entitlements" eyebrow="Catalogue" permission="tenants.view"><Registry /></PlatformShell>;
}

function Registry() {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { api<{ data: Entry[] }>("/platform/entitlements/registry").then((r) => setEntries(r.data)).catch((e) => setError(e instanceof Error ? e.message : "Could not load the registry")); }, []);

  if (error) return <div className="error-box" role="alert">{error}</div>;
  if (!entries) return <div className="panel" role="status">Loading the registry…</div>;
  return <>
    <p className="panel-description" style={{ marginBottom: 16 }}>Every key an organisation can be entitled to. Plans and overrides name these keys. A key is never renamed or reused. &quot;Not enforced yet&quot; means the server does not limit it yet.</p>
    {GROUPS.map(([type, title, description]) => <section className="panel" key={type} style={{ marginBottom: 16 }}>
      <div className="panel-title">{title}</div>
      <p className="panel-description">{description}</p>
      <div className="table-wrap"><table><thead><tr><th>Name</th><th>Key</th>{type !== "feature" && <th>Unit</th>}<th>Status</th></tr></thead><tbody>
        {entries.filter((e) => e.type === type).map((e) => <tr key={e.key}>
          <td><strong>{e.label}</strong><div className="muted" style={{ fontSize: 11 }}>{e.description}</div></td>
          <td><code className="key-code">{e.key}</code></td>
          {type !== "feature" && <td>{e.period ? `${e.unit}s a ${e.period}` : e.unit}</td>}
          <td><span className={`badge ${e.enforced ? "green" : ""}`}>{e.enforced ? "enforced" : "not enforced yet"}</span></td>
        </tr>)}
      </tbody></table></div>
    </section>)}
  </>;
}
