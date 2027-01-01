"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { SidePanel } from "@/components/knowledge-items";

export type ScorePart = { signal: string; points: number; label: string };
export type Score = { score: number; band: "hot" | "warm" | "cold"; reasons: string[]; breakdown?: ScorePart[]; base?: number };
type Rules = { base: number; bands: { hot: number; warm: number }; rules: Array<{ signal: string; name: string; rule: string }> };
const BAND_BADGE = { hot: "green", warm: "amber", cold: "" } as const;
const BAND_TEXT = { hot: "Hot", warm: "Warm", cold: "Cold" } as const;

/** The score on a lead card. Opens the full explanation. */
export function ScoreBadge({ s, name, organisationId }: { s?: Score; name: string; organisationId: string }) {
  const [open, setOpen] = useState(false);
  if (!s) return null;
  return <>
    <button type="button" className={`badge score-badge ${BAND_BADGE[s.band]}`} title="Why this score" aria-label={`Lead score ${s.score} of 100, ${s.band}. Show why`}
      onClick={(e) => { e.stopPropagation(); setOpen(true); }} onMouseDown={(e) => e.stopPropagation()}>{BAND_TEXT[s.band]} · {s.score}</button>
    {open && <ScorePanel s={s} name={name} organisationId={organisationId} onClose={() => setOpen(false)} />}
  </>;
}

function ScorePanel({ s, name, organisationId, onClose }: { s: Score; name: string; organisationId: string; onClose: () => void }) {
  const [rules, setRules] = useState<Rules | null>(null);
  useEffect(() => { void api<Rules>(`/organisations/${organisationId}/reports/lead-scoring`).then(setRules).catch(() => setRules(null)); }, [organisationId]);
  const base = s.base ?? rules?.base ?? 40;
  const parts = s.breakdown ?? [];
  const raw = base + parts.reduce((n, p) => n + p.points, 0);
  return <SidePanel title={`Lead score: ${name}`} onClose={onClose}><div className="side-panel-body">
    <div className="score-hero">
      <div className={`score-ring ${s.band}`} style={{ ["--pct" as string]: `${s.score}%` }}><span>{s.score}</span></div>
      <div><strong>{BAND_TEXT[s.band]} lead</strong><span>{s.band === "hot" ? "Likely to convert: follow up first." : s.band === "warm" ? "Worth a follow-up soon." : "Unlikely to convert without a nudge."}</span></div>
    </div>
    <table className="score-table"><tbody>
      <tr><td>Every lead starts at</td><td>{base}</td></tr>
      {parts.map((p) => <tr key={p.signal + p.label}><td>{p.label.charAt(0).toUpperCase() + p.label.slice(1)}</td><td className={p.points > 0 ? "up" : "down"}>{p.points > 0 ? `+${p.points}` : `−${Math.abs(p.points)}`}</td></tr>)}
      <tr className="total"><td>Score{raw !== s.score ? ` (${raw}, kept between 0 and 100)` : ""}</td><td>{s.score}</td></tr>
    </tbody></table>
    <details className="score-rules">
      <summary>How lead scores work</summary>
      <p>The score is worked out from this lead&apos;s own activity with fixed rules, not AI. It updates as the lead moves.
        {rules ? ` ${rules.bands.hot} and over is hot, ${rules.bands.warm} to ${rules.bands.hot - 1} warm, and under ${rules.bands.warm} cold.` : ""}</p>
      {rules && <dl>{rules.rules.map((r) => <div key={r.signal}><dt>{r.name}</dt><dd>{r.rule}</dd></div>)}</dl>}
    </details>
  </div></SidePanel>;
}
