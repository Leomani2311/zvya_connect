export type ScoreInput = {
  priority: string; ageDays: number; stageMoves: number; assigned: boolean;
  /** Smoothed historical win rate of the lead's source, 0..1. */
  sourceWinRate: number;
  appointments: { upcoming: number; completed: number; noShow: number };
  overdueTasks: number;
};
/** One signal that moved the score, with the points it added (+) or took away (−). */
export type ScorePart = { signal: Signal; points: number; label: string };
export type Score = {
  score: number; band: "hot" | "warm" | "cold";
  /** The three strongest signals, as text (kept for existing clients). */
  reasons: string[];
  /** Every signal that counted, strongest first. score = clamp(BASE + sum of points, 0, 100). */
  breakdown: ScorePart[];
  base: number;
};
type Signal = "priority" | "source" | "progress" | "appointment" | "missed_appointment" | "age" | "not_contacted" | "overdue" | "owner";

export const SCORE_BASE = 40;
export const BANDS = { hot: 70, warm: 40 } as const;

/** How each signal is scored, in words: shown to users as "How lead scores work". Keep in step with scoreLead. */
export const SCORING_RULES: Array<{ signal: Signal; name: string; rule: string }> = [
  { signal: "priority", name: "Priority", rule: "Urgent +20, high +12, normal 0, low −8" },
  { signal: "source", name: "Lead source track record", rule: "From −20 to +20, by how often leads from the same source were won in the last 180 days. A source with no history counts as 50%" },
  { signal: "progress", name: "Pipeline progress", rule: "+6 for each stage move, up to +18" },
  { signal: "appointment", name: "Appointments", rule: "Attended one +20, or has one coming up +15" },
  { signal: "missed_appointment", name: "Missed appointment", rule: "−10 if they didn't turn up" },
  { signal: "age", name: "Lead age", rule: "New in the last 2 days +10; over 2 weeks −8; over 30 days −15" },
  { signal: "not_contacted", name: "Not contacted", rule: "−10 if still in its first stage after 2 days" },
  { signal: "overdue", name: "Overdue follow-ups", rule: "−5 for each, up to −15" },
  { signal: "owner", name: "No owner", rule: "−5 while nobody is assigned" },
];

/**
 * Transparent, rule-based lead score (0-100). Each signal adds or removes points and every one is
 * returned, so staff can see exactly why a lead is hot or cold. No AI and no customer data beyond
 * the lead's own activity.
 */
export function scoreLead(i: ScoreInput): Score {
  const parts: ScorePart[] = [];
  const add = (signal: Signal, points: number, label: string) => { if (points) parts.push({ signal, points, label }); };
  add("priority", { URGENT: 20, HIGH: 12, NORMAL: 0, LOW: -8 }[i.priority] ?? 0, `${i.priority.toLowerCase()} priority`);
  add("source", Math.round((i.sourceWinRate - 0.5) * 40), `source converts ${Math.round(i.sourceWinRate * 100)}% of the time`);
  add("progress", Math.min(i.stageMoves, 3) * 6, `${i.stageMoves} stage move${i.stageMoves === 1 ? "" : "s"}`);
  if (i.appointments.completed) add("appointment", 20, "attended an appointment");
  else if (i.appointments.upcoming) add("appointment", 15, "has an upcoming appointment");
  if (i.appointments.noShow) add("missed_appointment", -10, "missed an appointment");
  if (i.ageDays <= 2) add("age", 10, "new in the last 2 days");
  else if (i.ageDays > 30) add("age", -15, "over 30 days old");
  else if (i.ageDays > 14) add("age", -8, "over 2 weeks old");
  if (!i.stageMoves && i.ageDays > 2) add("not_contacted", -10, "not contacted yet");
  add("overdue", -5 * Math.min(i.overdueTasks, 3), `${i.overdueTasks} overdue follow-up${i.overdueTasks === 1 ? "" : "s"}`);
  if (!i.assigned) add("owner", -5, "no owner");
  const score = Math.max(0, Math.min(100, SCORE_BASE + parts.reduce((s, p) => s + p.points, 0)));
  const breakdown = [...parts].sort((a, b) => Math.abs(b.points) - Math.abs(a.points));
  const reasons = breakdown.slice(0, 3).map((p) => `${p.points > 0 ? "+" : "−"} ${p.label}`);
  return { score, band: score >= BANDS.hot ? "hot" : score >= BANDS.warm ? "warm" : "cold", reasons, breakdown, base: SCORE_BASE };
}
