export type ScoreInput = {
  priority: string; ageDays: number; stageMoves: number; assigned: boolean;
  /** Smoothed historical win rate of the lead's source, 0..1. */
  sourceWinRate: number;
  appointments: { upcoming: number; completed: number; noShow: number };
  overdueTasks: number;
};
export type Score = { score: number; band: "hot" | "warm" | "cold"; reasons: string[] };

/**
 * Transparent, rule-based lead score (0-100). Each signal adds or removes points and the
 * strongest signals are returned as reasons, so staff can see why a lead is hot or cold.
 */
export function scoreLead(i: ScoreInput): Score {
  const parts: Array<[number, string]> = [];
  const add = (points: number, reason: string) => { if (points) parts.push([points, reason]); };
  add({ URGENT: 20, HIGH: 12, NORMAL: 0, LOW: -8 }[i.priority] ?? 0, `${i.priority.toLowerCase()} priority`);
  add(Math.round((i.sourceWinRate - 0.5) * 40), `source converts ${Math.round(i.sourceWinRate * 100)}% of the time`);
  add(Math.min(i.stageMoves, 3) * 6, `${i.stageMoves} stage move${i.stageMoves === 1 ? "" : "s"}`);
  if (i.appointments.completed) add(20, "attended an appointment");
  else if (i.appointments.upcoming) add(15, "has an upcoming appointment");
  if (i.appointments.noShow) add(-10, "missed an appointment");
  if (i.ageDays <= 2) add(10, "new in the last 2 days");
  else if (i.ageDays > 30) add(-15, "over 30 days old");
  else if (i.ageDays > 14) add(-8, "over 2 weeks old");
  if (!i.stageMoves && i.ageDays > 2) add(-10, "not contacted yet");
  add(-5 * Math.min(i.overdueTasks, 3), `${i.overdueTasks} overdue follow-up${i.overdueTasks === 1 ? "" : "s"}`);
  if (!i.assigned) add(-5, "no owner");
  const score = Math.max(0, Math.min(100, 40 + parts.reduce((s, [p]) => s + p, 0)));
  const reasons = [...parts].sort((a, b) => Math.abs(b[0]) - Math.abs(a[0])).slice(0, 3).map(([p, r]) => `${p > 0 ? "+" : "−"} ${r}`);
  return { score, band: score >= 70 ? "hot" : score >= 40 ? "warm" : "cold", reasons };
}
