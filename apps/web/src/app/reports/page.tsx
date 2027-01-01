"use client";
import Link from "next/link";

import { useCallback, useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { Stars } from "@/components/stars";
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
  lostReasons?: Array<{ reason: string; leads: number }>;
  feedback?: { sent: number; answered: number; responseRate: number | null; average: number | null; distribution: Array<{ stars: number; count: number }> };
};
const LOST_LABEL: Record<string, string> = {
  PRICE: "Price", TIMING: "Not the right time", COMPETITOR: "Chose someone else", NO_RESPONSE: "Stopped responding",
  NOT_A_FIT: "Not a fit", NO_LONGER_NEEDED: "No longer needed", SPAM_OR_DUPLICATE: "Spam or duplicate", OTHER: "Other", NOT_RECORDED: "Not recorded",
};
type Pipeline = { id: string; name: string; isDefault: boolean };
type Me = { organisations: Array<{ role: string; organisation: { id: string } }> };

const RANGES = [[7, "7 days"], [30, "30 days"], [90, "90 days"], [365, "12 months"]] as const;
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
  const lostTotal = data?.lostReasons?.reduce((n, r) => n + r.leads, 0) ?? 0;
  return <AppShell section="Insights">
    <div className="page-head"><div><h1>Insights</h1><p>{data?.note ?? "Enquiries, conversions and how quickly your team responds."}</p></div></div>
    <div className="toolbar">
      <div className="segmented" role="group" aria-label="Date range">{RANGES.map(([d, l]) => <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}>{l}</button>)}</div>
      <select aria-label="Pipeline" className="select-control" value={pipelineId} onChange={(e) => setPipelineId(e.target.value)}><option value="">Default pipeline</option>{pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}
    {!data ? <div className="metric-grid">{[0, 1, 2, 3].map((i) => <div key={i} className="metric-card"><span className="skeleton" style={{ width: "60%", height: 12 }} /><span className="skeleton" style={{ width: 80, height: 28, marginTop: 12 }} /></div>)}</div> : <>
      <div className="metric-grid report-metrics">
        <Stat label="New leads" value={data.totals.leads.toLocaleString("en-IN")} note={`${data.totals.open} still open`} />
        <Stat label="Win rate" value={rate(data.totals.conversionRate)} note={`${data.totals.converted} won · ${data.totals.lost} lost`} />
        <Stat label="Median first response" value={hours(data.responseTime.medianHours)} note={`${rate(data.responseTime.within24h)} within 24 hours`} />
        <Stat label="Appointment show-up" value={rate(data.appointments.showRate)} note={`${data.appointments.completed} attended · ${data.appointments.noShow} no-show`} />
        <Stat label="Follow-ups on time" value={rate(data.followUps.completedOnTime)} note={`${data.followUps.overdueNow} overdue now`} />
      </div>

      <section className="panel report-main">
        <div className="panel-heading"><div><div className="panel-title">Leads and wins per day</div><div className="panel-description">Won counts leads created that day that are now in a won stage.</div></div></div>
        <TrendChart data={data.series} series={[{ key: "leads", label: "New leads" }, { key: "converted", label: "Won" }]} />
      </section>

      <div className="report-grid">
        <section className="panel"><div className="panel-heading"><div><div className="panel-title">Funnel: {data.pipeline.name}</div><div className="panel-description">How far this period&apos;s leads have got. {data.pipeline.lost} lost.</div></div></div>
          {data.pipeline.funnel[0]?.reached ? <FunnelBars rows={data.pipeline.funnel} /> : <p className="muted">No leads in this pipeline for the period.</p>}
        </section>
        <section className="panel"><div className="panel-heading"><div><div className="panel-title">Why leads were lost</div><div className="panel-description">{lostTotal ? `${lostTotal} lost in this period` : "Asked when a lead moves to a lost stage"}</div></div></div>
          {lostTotal ? <ul className="bar-list">{data.lostReasons!.map((r) => <li key={r.reason} className={r.reason === "NOT_RECORDED" ? "quiet" : ""}>
            <span className="bar-list-label">{LOST_LABEL[r.reason] ?? r.reason}</span><span className="bar-list-value">{r.leads} <span className="muted">· {Math.round((r.leads / lostTotal) * 100)}%</span></span>
            <span className="bar-list-bar"><span style={{ width: `${(r.leads / lostTotal) * 100}%` }} /></span>
          </li>)}</ul> : <p className="muted">No lost leads in this period.</p>}
        </section>
      </div>

      <section className="panel flush report-section">
        <div className="panel-heading padded" style={{ flexWrap: "wrap", gap: 8 }}><div><div className="panel-title">Lead sources</div><div className="panel-description">Add monthly spend to see what each lead and each win costs.</div></div>
          {canSetSpend && <label className="muted" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>Spend for <input type="month" className="select-control compact" value={spendMonth} onChange={(e) => { setSpendMonth(e.target.value); setSpendDraft({}); }} /></label>}</div>
        <div className="table-wrap"><table><thead><tr><th>Source</th><th>Leads</th><th>Won</th><th>Win rate</th><th>Spend</th><th>Cost per lead</th><th>Cost per win</th>{canSetSpend && <th>Spend in {spendMonth}</th>}</tr></thead><tbody>
          {data.bySource.map((s) => <tr key={s.source}>
            <td className="strong">{s.source}</td>
            <td><span className="inline-bar"><span style={{ width: `${(s.leads / maxSource) * 100}%` }} /></span>{s.leads}</td>
            <td>{s.converted}</td><td>{rate(s.conversionRate)}</td><td>{s.spend ? inr(s.spend) : "—"}</td><td>{inr(s.costPerLead)}</td><td>{inr(s.costPerConversion)}</td>
            {canSetSpend && <td><input aria-label={`Spend for ${s.source}`} className="select-control compact" style={{ width: 110 }} inputMode="decimal" placeholder="₹ amount" value={spendDraft[s.source] ?? ""} onChange={(e) => setSpendDraft({ ...spendDraft, [s.source]: e.target.value })} onBlur={() => void saveSpend(s.source)} onKeyDown={(e) => { if (e.key === "Enter") void saveSpend(s.source); }} /></td>}
          </tr>)}
          {!data.bySource.length && <tr><td colSpan={8} className="muted">No leads in this period.</td></tr>}
        </tbody></table></div>
        <p className="public-note padded">Spend counts whole months that overlap the range.</p>
      </section>

      <div className="report-grid">
        <section className="panel flush"><div className="panel-heading padded"><div><div className="panel-title">Team</div><div className="panel-description">Win rate is won ÷ (won + lost); open leads aren&apos;t counted.</div></div></div>
          {data.team.length ? <div className="table-wrap"><table><thead><tr><th>Owner</th><th>Leads</th><th>Won</th><th>Lost</th><th>Win rate</th></tr></thead><tbody>
            {data.team.map((t) => <tr key={t.userId ?? "none"}><td className="strong">{t.name}</td><td>{t.leads}</td><td>{t.converted}</td><td>{t.lost}</td><td>{rate(t.conversionRate)}</td></tr>)}
          </tbody></table></div> : <p className="muted padded">No leads yet.</p>}
        </section>
        <AiInsights orgId={orgId} days={days} pipelineId={pipelineId} />
      </div>

      <section className="panel report-section">
        <div className="panel-heading"><div><div className="panel-title">Customer feedback</div><div className="panel-description">Ratings from customers after a close, in this period.</div></div><Link className="toolbar-link" href="/settings/feedback">Settings and answers</Link></div>
        {data.feedback?.sent ? <div className="feedback-report">
          <div><div className="metric-value">{data.feedback.average ?? "—"}</div>{data.feedback.average !== null && <Stars value={data.feedback.average} size={16} />}<div className="metric-note">{data.feedback.answered} of {data.feedback.sent} answered ({rate(data.feedback.responseRate)})</div></div>
          <ul className="star-bars wide">{[...data.feedback.distribution].reverse().map((d) => <li key={d.stars}><span>{d.stars}</span><span className="star-bar"><span style={{ width: `${data.feedback!.answered ? (d.count / data.feedback!.answered) * 100 : 0}%` }} /></span><span>{d.count}</span></li>)}</ul>
        </div> : <p className="muted">No feedback requests sent in this period. Turn them on in <Link className="customer-link" href="/settings/feedback">Customer feedback</Link>.</p>}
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
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">AI insights</div><div className="panel-description">A plain-English read of these numbers, with next steps. Only totals are shared with the AI, never customer details.</div></div>
      <button className="button secondary" disabled={busy || !orgId} onClick={() => void generate()}>{busy ? "Thinking…" : data ? "Refresh" : "Generate"}</button></div>
    {error && <p className="error-text">{error}</p>}
    {data && <><p style={{ fontSize: 14, fontWeight: 600, color: "var(--text)", margin: "0 0 8px" }}>{data.headline}</p>
      {data.insights.map((i) => <div className="task-row" key={i.title}><span className={`badge ${i.priority === "high" ? "amber" : ""}`}>{i.priority}</span><div><div className="task-title">{i.title}</div><div className="task-meta" style={{ whiteSpace: "normal" }}>{i.finding}</div><div className="task-meta" style={{ whiteSpace: "normal", color: "var(--primary-strong)" }}>Next step: {i.action}</div></div></div>)}
      <p className="public-note">AI-generated from your report; check before acting.</p></>}
  </section>;
}

function Stat({ label, value, note }: { label: string; value: string | number; note: string }) {
  return <div className="metric-card"><div className="metric-label">{label}</div><div className="metric-value">{value}</div><div className="metric-note">{note}</div></div>;
}
