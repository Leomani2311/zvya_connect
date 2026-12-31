"use client";

import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { FunnelBars, TrendChart } from "@/components/trend-chart";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type SourceRow = { source: string; leads: number; converted: number; lost: number; spend: number; conversionRate: number | null; costPerLead: number | null; costPerConversion: number | null };
type Summary = {
  note: string; totals: { leads: number; open: number; converted: number; lost: number; conversionRate: number | null };
  bySource: SourceRow[]; series: Array<{ date: string; leads: number; converted: number }>;
  pipeline: { id: string; name: string; lost: number; funnel: Array<{ name: string; reached: number; ofFirst: number | null; outcome: string }> };
  team: Array<{ userId: string | null; name: string; leads: number; converted: number; lost: number; conversionRate: number | null }>;
  responseTime: { contacted: number; notYetContacted: number; medianHours: number | null; within24h: number | null };
  appointments: { booked: number; completed: number; noShow: number; showRate: number | null };
  followUps: { completed: number; completedOnTime: number | null; overdueNow: number };
};
type Pipeline = { id: string; name: string; isDefault: boolean };
type Me = { organisations: Array<{ role: string; organisation: { id: string } }> };

const RANGES = [[7, "Last 7 days"], [30, "Last 30 days"], [90, "Last 90 days"], [365, "Last 12 months"]] as const;
const inr = (n: number | null) => n === null ? "—" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const rate = (n: number | null) => n === null ? "—" : `${n}%`;
const hours = (h: number | null) => h === null ? "—" : h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h.toFixed(1)} h` : `${(h / 24).toFixed(1)} days`;

export default function ReportsPage() {
  const orgId = useOrganisationId();
  const [days, setDays] = useState(30);
  const [pipelineId, setPipelineId] = useState("");
  const [pipelines, setPipelines] = useState<Pipeline[]>([]);
  const [data, setData] = useState<Summary | null>(null);
  const [canSetSpend, setCanSetSpend] = useState(false);
  const [spendMonth, setSpendMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [spendDraft, setSpendDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState("");

  useEffect(() => {
    if (!orgId) return;
    api<Pipeline[]>(`/organisations/${orgId}/pipelines`).then(setPipelines).catch(() => undefined);
    api<Me>("/auth/me").then((me) => setCanSetSpend(["OWNER", "ADMIN", "MARKETING_MANAGER"].includes(me.organisations.find((o) => o.organisation.id === orgId)?.role ?? ""))).catch(() => undefined);
  }, [orgId]);
  const load = useCallback(async () => {
    if (!orgId) return;
    setError("");
    const to = new Date(); const from = new Date(to.getTime() - days * 86400e3);
    try { setData(await api<Summary>(`/organisations/${orgId}/reports/summary?from=${from.toISOString()}&to=${to.toISOString()}${pipelineId ? `&pipelineId=${pipelineId}` : ""}`)); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load reports"); }
  }, [orgId, days, pipelineId]);
  useEffect(() => { void load(); }, [load]);

  async function saveSpend(source: string) {
    const value = spendDraft[source];
    if (value === undefined) return;
    try { await api(`/organisations/${orgId}/reports/spend`, { method: "PUT", body: JSON.stringify({ source, month: spendMonth, amount: Number(value) || 0 }) }); setSpendDraft((d) => { const n = { ...d }; delete n[source]; return n; }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to save spend"); }
  }

  const maxSource = Math.max(1, ...(data?.bySource.map((s) => s.leads) ?? [1]));
  return <AppShell section="Reports">
    <div className="page-head"><div><div className="eyebrow">Performance</div><h1>Reports</h1><p className="subhead">{data?.note ?? "Lead activity, conversion and team performance."}</p></div></div>
    <div className="form-actions" style={{ flexWrap: "wrap", marginBottom: 14 }}>
      <select aria-label="Date range" className="select-control" value={days} onChange={(e) => setDays(Number(e.target.value))}>{RANGES.map(([d, l]) => <option key={d} value={d}>{l}</option>)}</select>
      <select aria-label="Pipeline for funnel" className="select-control" value={pipelineId} onChange={(e) => setPipelineId(e.target.value)}><option value="">Default pipeline</option>{pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {!data ? <p className="muted">Loading reports…</p> : <>
      <div className="metric-grid" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))", marginTop: 0 }}>
        <Stat label="New leads" value={data.totals.leads} note={`${data.totals.open} still open`} />
        <Stat label="Conversion rate" value={rate(data.totals.conversionRate)} note={`${data.totals.converted} won · ${data.totals.lost} lost`} />
        <Stat label="Median first response" value={hours(data.responseTime.medianHours)} note={`${rate(data.responseTime.within24h)} contacted within 24 h`} />
        <Stat label="Appointment show-up" value={rate(data.appointments.showRate)} note={`${data.appointments.completed} attended · ${data.appointments.noShow} no-show`} />
        <Stat label="Follow-ups on time" value={rate(data.followUps.completedOnTime)} note={`${data.followUps.overdueNow} overdue right now`} />
      </div>
      <AiInsights orgId={orgId} days={days} pipelineId={pipelineId} />
      <section className="panel" style={{ marginBottom: 16 }}><div className="panel-title" style={{ marginBottom: 8 }}>Leads and conversions per day</div>
        <TrendChart data={data.series} series={[{ key: "leads", label: "New leads" }, { key: "converted", label: "Converted" }]} />
        <p className="public-note">“Converted” counts leads created on that day that are now in a Won stage.</p>
      </section>
      <div className="content-grid" style={{ marginBottom: 16 }}>
        <section className="panel"><div className="panel-heading"><div><div className="panel-title">Funnel: {data.pipeline.name}</div><div className="panel-description">How far leads created in this period have got. {data.pipeline.lost} lost.</div></div></div>
          {data.pipeline.funnel[0]?.reached ? <FunnelBars rows={data.pipeline.funnel} /> : <p className="muted">No leads in this pipeline for the period.</p>}
        </section>
        <section className="panel"><div className="panel-title" style={{ marginBottom: 10 }}>Team</div>
          {data.team.length ? <div className="table-wrap"><table><thead><tr><th>Owner</th><th>Leads</th><th>Won</th><th>Lost</th><th>Win rate</th></tr></thead><tbody>
            {data.team.map((t) => <tr key={t.userId ?? "none"}><td>{t.name}</td><td>{t.leads}</td><td>{t.converted}</td><td>{t.lost}</td><td>{rate(t.conversionRate)}</td></tr>)}
          </tbody></table></div> : <p className="muted">No leads yet.</p>}
          <p className="public-note">Win rate = won ÷ (won + lost); open leads are not counted.</p>
        </section>
      </div>
      <section className="panel">
        <div className="panel-heading" style={{ flexWrap: "wrap", gap: 8 }}><div><div className="panel-title">Lead sources</div><div className="panel-description">Add monthly marketing spend to see cost per lead and per conversion.</div></div>
          {canSetSpend && <label className="muted" style={{ display: "flex", gap: 6, alignItems: "center" }}>Spend for <input type="month" className="select-control" value={spendMonth} onChange={(e) => { setSpendMonth(e.target.value); setSpendDraft({}); }} /></label>}</div>
        <div className="table-wrap"><table><thead><tr><th>Source</th><th>Leads</th><th>Won</th><th>Win rate</th><th>Spend in period</th><th>Cost / lead</th><th>Cost / conversion</th>{canSetSpend && <th>Set spend ({spendMonth})</th>}</tr></thead><tbody>
          {data.bySource.map((s) => <tr key={s.source}>
            <td>{s.source}</td>
            <td><span className="inline-bar"><span style={{ width: `${(s.leads / maxSource) * 100}%` }} /></span>{s.leads}</td>
            <td>{s.converted}</td><td>{rate(s.conversionRate)}</td><td>{s.spend ? inr(s.spend) : "—"}</td><td>{inr(s.costPerLead)}</td><td>{inr(s.costPerConversion)}</td>
            {canSetSpend && <td><input aria-label={`Spend for ${s.source}`} className="select-control" style={{ width: 110 }} inputMode="decimal" placeholder="₹ amount" value={spendDraft[s.source] ?? ""} onChange={(e) => setSpendDraft({ ...spendDraft, [s.source]: e.target.value })} onBlur={() => void saveSpend(s.source)} onKeyDown={(e) => { if (e.key === "Enter") void saveSpend(s.source); }} /></td>}
          </tr>)}
          {!data.bySource.length && <tr><td colSpan={8} className="muted">No leads in this period.</td></tr>}
        </tbody></table></div>
        <p className="public-note">Spend is counted for whole months overlapping the selected range.</p>
      </section>
    </>}
  </AppShell>;
}

type Insights = { headline: string; insights: Array<{ title: string; finding: string; action: string; priority: "high" | "medium" | "low" }> };

/** On-demand AI read of the report. Only aggregated numbers are sent; no customer details. */
function AiInsights({ orgId, days, pipelineId }: { orgId: string; days: number; pipelineId: string }) {
  const [data, setData] = useState<Insights | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { setData(null); setError(""); }, [days, pipelineId]);
  async function generate() {
    setBusy(true); setError("");
    const to = new Date(); const from = new Date(to.getTime() - days * 86400e3);
    try { setData(await api<Insights>(`/organisations/${orgId}/reports/insights`, { method: "POST", body: JSON.stringify({ from: from.toISOString(), to: to.toISOString(), ...(pipelineId ? { pipelineId } : {}) }) })); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to generate insights"); } finally { setBusy(false); }
  }
  return <section className="panel" style={{ marginBottom: 16 }}>
    <div className="panel-heading"><div><div className="panel-title">AI insights</div><div className="panel-description">A plain-English read of these numbers with suggested next steps. Only totals are shared with the AI, never customer details.</div></div>
      <button className="button secondary" disabled={busy || !orgId} onClick={() => void generate()}>{busy ? "Thinking…" : data ? "Refresh" : "Generate"}</button></div>
    {error && <p className="error-text">{error}</p>}
    {data && <><p style={{ fontSize: 13, fontWeight: 600, color: "var(--navy-800)", margin: "0 0 10px" }}>{data.headline}</p>
      {data.insights.map((i) => <div className="task-row" key={i.title}><span className={`badge ${i.priority === "high" ? "amber" : ""}`}>{i.priority}</span><div><div className="task-title">{i.title}</div><div className="task-meta" style={{ whiteSpace: "normal" }}>{i.finding}</div><div className="task-meta" style={{ whiteSpace: "normal", color: "var(--blue-700)" }}>Next step: {i.action}</div></div></div>)}
      <p className="public-note">AI-generated from your report; check before acting.</p></>}
  </section>;
}

function Stat({ label, value, note }: { label: string; value: string | number; note: string }) {
  return <div className="metric-card"><div className="metric-label">{label}</div><div className="metric-value">{value}</div><div className="metric-note">{note}</div></div>;
}
