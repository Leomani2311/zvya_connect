// Lead scores: each rule, the breakdown adding up to the score, bands and clamping.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SCORE_BASE, SCORING_RULES, scoreLead, type ScoreInput } from "../src/modules/reports/scoring.js";

const lead = (over: Partial<ScoreInput> = {}): ScoreInput => ({
  priority: "NORMAL", ageDays: 5, stageMoves: 1, assigned: true, sourceWinRate: 0.5,
  appointments: { upcoming: 0, completed: 0, noShow: 0 }, overdueTasks: 0, ...over,
});
const sum = (s: ReturnType<typeof scoreLead>) => Math.max(0, Math.min(100, s.base + s.breakdown.reduce((n, p) => n + p.points, 0)));

describe("lead scores", () => {
  test("the breakdown always adds up to the score", () => {
    for (const input of [lead(), lead({ priority: "URGENT", stageMoves: 5, appointments: { upcoming: 0, completed: 1, noShow: 0 }, ageDays: 1, sourceWinRate: 0.9 }),
      lead({ priority: "LOW", stageMoves: 0, ageDays: 40, overdueTasks: 7, assigned: false, sourceWinRate: 0.05, appointments: { upcoming: 0, completed: 0, noShow: 2 } })]) {
      const s = scoreLead(input);
      assert.equal(s.score, sum(s));
      assert.equal(s.base, SCORE_BASE);
    }
  });
  test("each signal moves the score as documented", () => {
    const points = (over: Partial<ScoreInput>, signal: string) => scoreLead(lead(over)).breakdown.find((p) => p.signal === signal)?.points ?? 0;
    assert.equal(points({ priority: "URGENT" }, "priority"), 20);
    assert.equal(points({ priority: "LOW" }, "priority"), -8);
    assert.equal(points({ sourceWinRate: 1 }, "source"), 20);
    assert.equal(points({ sourceWinRate: 0 }, "source"), -20);
    assert.equal(points({ stageMoves: 9 }, "progress"), 18, "capped at 3 moves");
    assert.equal(points({ appointments: { upcoming: 1, completed: 1, noShow: 0 } }, "appointment"), 20, "attended beats upcoming");
    assert.equal(points({ appointments: { upcoming: 1, completed: 0, noShow: 0 } }, "appointment"), 15);
    assert.equal(points({ appointments: { upcoming: 0, completed: 0, noShow: 1 } }, "missed_appointment"), -10);
    assert.equal(points({ ageDays: 1 }, "age"), 10);
    assert.equal(points({ ageDays: 20 }, "age"), -8);
    assert.equal(points({ ageDays: 31 }, "age"), -15);
    assert.equal(points({ stageMoves: 0, ageDays: 3 }, "not_contacted"), -10);
    assert.equal(points({ stageMoves: 0, ageDays: 1 }, "not_contacted"), 0, "new leads aren't late yet");
    assert.equal(points({ overdueTasks: 10 }, "overdue"), -15, "capped at 3");
    assert.equal(points({ assigned: false }, "owner"), -5);
  });
  test("bands and limits", () => {
    const hot = scoreLead(lead({ priority: "URGENT", stageMoves: 3, appointments: { upcoming: 0, completed: 1, noShow: 0 }, ageDays: 1, sourceWinRate: 1 }));
    assert.equal(hot.score, 100, "clamped at 100"); assert.equal(hot.band, "hot");
    const cold = scoreLead(lead({ priority: "LOW", stageMoves: 0, ageDays: 60, overdueTasks: 5, assigned: false, sourceWinRate: 0, appointments: { upcoming: 0, completed: 0, noShow: 1 } }));
    assert.equal(cold.score, 0, "clamped at 0"); assert.equal(cold.band, "cold");
    assert.equal(scoreLead(lead({ stageMoves: 0, ageDays: 2 })).band, "warm");
    assert.equal(scoreLead(lead()).reasons.length, Math.min(3, scoreLead(lead()).breakdown.length));
  });
  test("every signal in the code has a written rule", () => {
    const written = new Set(SCORING_RULES.map((r) => r.signal));
    const seen = new Set<string>();
    for (const input of [lead({ priority: "URGENT", sourceWinRate: 0.9, stageMoves: 2, appointments: { upcoming: 0, completed: 1, noShow: 1 }, ageDays: 40, overdueTasks: 1, assigned: false }), lead({ stageMoves: 0, ageDays: 3 })]) {
      for (const p of scoreLead(input).breakdown) seen.add(p.signal);
    }
    for (const s of seen) assert.ok(written.has(s as never), `${s} is explained to users`);
  });
});
