"use client";

import { useMemo, useRef, useState } from "react";

// Validated categorical pair (light surface): ΔE CVD 23.4, normal 30.6, contrast ≥ 3:1.
export const SERIES_COLORS = ["#0284c7", "#d97706"] as const;

type Point = { date: string } & Record<string, number | string>;
type Series = { key: string; label: string };

/**
 * Line chart for daily counts: one shared y-axis, 2px lines, recessive grid,
 * legend + end-of-line direct labels, crosshair tooltip on hover, and a table view.
 */
export function TrendChart({ data, series, height = 220 }: { data: Point[]; series: Series[]; height?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);
  const width = 720, pad = { top: 14, right: 86, bottom: 26, left: 34 };
  const innerW = width - pad.left - pad.right, innerH = height - pad.top - pad.bottom;

  const { max, ticks, x, y } = useMemo(() => {
    const raw = Math.max(1, ...data.flatMap((d) => series.map((s) => Number(d[s.key]) || 0)));
    const step = raw <= 5 ? 1 : Math.ceil(raw / 4 / Math.pow(10, Math.floor(Math.log10(raw / 4)))) * Math.pow(10, Math.floor(Math.log10(raw / 4)));
    const top = Math.ceil(raw / step) * step;
    const t: number[] = []; for (let v = 0; v <= top; v += step) t.push(v);
    return {
      max: top, ticks: t,
      x: (i: number) => pad.left + (data.length <= 1 ? innerW / 2 : (i / (data.length - 1)) * innerW),
      y: (v: number) => pad.top + innerH - (v / top) * innerH,
    };
  }, [data, series, innerW, innerH, pad.left, pad.top]);

  const fmtDay = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  const labelEvery = Math.max(1, Math.ceil(data.length / 7));

  function onMove(e: React.PointerEvent<SVGSVGElement>) {
    const rect = svgRef.current!.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * width;
    const i = Math.round(((px - pad.left) / innerW) * (data.length - 1));
    setHover(Math.max(0, Math.min(data.length - 1, i)));
  }

  return <div>
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 6 }}>
      <div className="chart-legend">{series.map((s, i) => <span key={s.key}><i style={{ background: SERIES_COLORS[i] }} />{s.label}</span>)}</div>
      <button className="chip-button" onClick={() => setAsTable((v) => !v)}>{asTable ? "Show chart" : "Show table"}</button>
    </div>
    {asTable ? <div className="table-wrap" style={{ maxHeight: height + 40 }}><table><thead><tr><th>Date</th>{series.map((s) => <th key={s.key}>{s.label}</th>)}</tr></thead><tbody>
      {data.map((d) => <tr key={d.date}><td>{fmtDay(d.date)}</td>{series.map((s) => <td key={s.key}>{d[s.key]}</td>)}</tr>)}
    </tbody></table></div> :
    <div style={{ position: "relative" }}>
      <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={`${series.map((s) => s.label).join(" and ")} per day`} onPointerMove={onMove} onPointerLeave={() => setHover(null)} style={{ display: "block", touchAction: "pan-y" }}>
        {ticks.map((t) => <g key={t}><line x1={pad.left} x2={pad.left + innerW} y1={y(t)} y2={y(t)} stroke="#e3eef5" strokeWidth={1} /><text x={pad.left - 6} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10} fill="#77858b">{t}</text></g>)}
        {data.map((d, i) => i % labelEvery === 0 || i === data.length - 1 ? <text key={d.date} x={x(i)} y={height - 8} textAnchor="middle" fontSize={10} fill="#77858b">{fmtDay(d.date)}</text> : null)}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + innerH} stroke="#94a3b8" strokeWidth={1} strokeDasharray="3 3" />}
        {series.map((s, si) => {
          const path = data.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(Number(d[s.key]) || 0).toFixed(1)}`).join("");
          const last = data.at(-1);
          return <g key={s.key}>
            <path d={path} fill="none" stroke={SERIES_COLORS[si]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {last && <text x={x(data.length - 1) + 8} y={y(Number(last[s.key]) || 0)} dy="0.32em" fontSize={11} fill="#304148">{s.label}</text>}
            {hover !== null && <circle cx={x(hover)} cy={y(Number(data[hover]![s.key]) || 0)} r={4.5} fill={SERIES_COLORS[si]} stroke="#fff" strokeWidth={2} />}
          </g>;
        })}
        <line x1={pad.left} x2={pad.left + innerW} y1={pad.top + innerH} y2={pad.top + innerH} stroke="#cbd5e1" strokeWidth={1} />
      </svg>
      {hover !== null && data[hover] && <div className="chart-tooltip" style={{ left: `${(x(hover) / width) * 100}%`, transform: x(hover) > width * 0.6 ? "translateX(calc(-100% - 10px))" : "translateX(10px)" }}>
        <strong>{fmtDay(data[hover]!.date)}</strong>
        {series.map((s, i) => <div key={s.key}><i style={{ background: SERIES_COLORS[i] }} />{s.label}<b>{data[hover]![s.key]}</b></div>)}
      </div>}
      <span className="sr-only">Highest daily value {max}.</span>
    </div>}
  </div>;
}

/** Horizontal bars for a stage funnel: single hue, value + share labelled at the bar end, hover title. */
export function FunnelBars({ rows }: { rows: Array<{ name: string; reached: number; ofFirst: number | null; outcome: string }> }) {
  const top = Math.max(1, ...rows.map((r) => r.reached));
  return <div style={{ display: "grid", gap: 8 }}>{rows.map((r) => <div key={r.name} className="funnel-row" title={`${r.name}: ${r.reached} lead(s) reached this stage${r.ofFirst !== null ? ` (${r.ofFirst}% of the first stage)` : ""}`}>
    <span className="funnel-label">{r.name}</span>
    <span className="funnel-track"><span className="funnel-bar" style={{ width: `${Math.max(r.reached ? 2 : 0, (r.reached / top) * 100)}%` }} /></span>
    <span className="funnel-value">{r.reached}{r.ofFirst !== null && <em> · {r.ofFirst}%</em>}</span>
  </div>)}</div>;
}
