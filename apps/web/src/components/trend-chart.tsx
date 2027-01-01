"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

// Deep sky blue and pastel purple from the theme: both ≥3:1 against white, so thin lines stay visible.
export const SERIES_COLORS = ["#0284c7", "#9275f5"] as const;

type Point = { date: string } & Record<string, number | string>;
type Series = { key: string; label: string };

/**
 * Line chart for daily counts: one shared y-axis, 2px lines, recessive grid,
 * legend + end-of-line direct labels, crosshair tooltip on hover, and a table view.
 */
export function TrendChart({ data, series, height = 220 }: { data: Point[]; series: Series[]; height?: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const chartId = useId().replace(/:/g, "");
  const svgRef = useRef<SVGSVGElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  // Drawn at the container's real width, so text and line weights stay at their pixel sizes
  // instead of being scaled up with the viewBox on wide screens.
  const [width, setWidth] = useState(720);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(([entry]) => { const w = Math.round(entry!.contentRect.width); if (w > 0) setWidth(w); });
    observer.observe(box);
    return () => observer.disconnect();
  }, [asTable]);
  const pad = { top: 14, right: 86, bottom: 26, left: 34 };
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
  const labelEvery = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor(innerW / 90))));

  const fmtDay = (iso: string) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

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
    <div ref={boxRef} style={{ position: "relative" }}>
      <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={`${series.map((s) => s.label).join(" and ")} per day`} onPointerMove={onMove} onPointerLeave={() => setHover(null)} style={{ display: "block", touchAction: "pan-y" }}>
        {ticks.map((t) => <g key={t}><line x1={pad.left} x2={pad.left + innerW} y1={y(t)} y2={y(t)} stroke="#e3e9f2" strokeWidth={1} /><text x={pad.left - 6} y={y(t)} dy="0.32em" textAnchor="end" fontSize={10} fill="#6b7a90">{t}</text></g>)}
        {data.map((d, i) => i % labelEvery === 0 || i === data.length - 1 ? <text key={d.date} x={x(i)} y={height - 8} textAnchor="middle" fontSize={10} fill="#6b7a90">{fmtDay(d.date)}</text> : null)}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + innerH} stroke="#98a4b5" strokeWidth={1} strokeDasharray="3 3" />}
        <defs>
          <filter id={`${chartId}-lift`} x="-5%" y="-20%" width="110%" height="160%"><feDropShadow dx="0" dy="4" stdDeviation="3" floodOpacity=".22" /></filter>
          {series.map((s, si) => <linearGradient key={s.key} id={`${chartId}-fill-${si}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={SERIES_COLORS[si]} stopOpacity={0.22} />
            <stop offset="100%" stopColor={SERIES_COLORS[si]} stopOpacity={0} />
          </linearGradient>)}
        </defs>
        {series.map((s, si) => {
          const path = data.map((d, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(Number(d[s.key]) || 0).toFixed(1)}`).join("");
          const area = data.length ? `${path}L${x(data.length - 1).toFixed(1)},${pad.top + innerH}L${x(0).toFixed(1)},${pad.top + innerH}Z` : "";
          const last = data.at(-1);
          return <g key={s.key}>
            {area && <path d={area} fill={`url(#${chartId}-fill-${si})`} stroke="none" />}
            <path d={path} fill="none" stroke={SERIES_COLORS[si]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" filter={`url(#${chartId}-lift)`} />
            {last && <text x={x(data.length - 1) + 8} y={y(Number(last[s.key]) || 0)} dy="0.32em" fontSize={11} fontWeight={600} fill={SERIES_COLORS[si]}>{s.label}</text>}
            {hover !== null && <circle cx={x(hover)} cy={y(Number(data[hover]![s.key]) || 0)} r={4.5} fill={SERIES_COLORS[si]} stroke="#fff" strokeWidth={2} />}
          </g>;
        })}
        <line x1={pad.left} x2={pad.left + innerW} y1={pad.top + innerH} y2={pad.top + innerH} stroke="#d5deea" strokeWidth={1} />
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
