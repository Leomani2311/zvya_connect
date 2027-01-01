import { BadRequestException, HttpException, HttpStatus, Injectable, ServiceUnavailableException } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { generateInsights } from "./ai-insights.js";
import { scoreLead } from "./scoring.js";
import { z } from "zod";
import { AuditService } from "../core/audit.service.js";
import { DatabaseService } from "../core/database.service.js";
import type { Ctx } from "../core/request-context.js";
import { parse } from "../core/validation.js";

const DAY = 86_400_000;
/** AI insight requests allowed per organisation per UTC day (each one is a paid model call). */
export const aiDailyLimit = () => Math.max(0, Number(process.env.AI_INSIGHTS_DAILY_LIMIT ?? 20) || 0);
const pct = (num: number, den: number) => (den ? Math.round((num / den) * 1000) / 10 : null);
/** Median of a numeric array (sorts a copy: O(n log n)). */
function median(values: number[]) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

@Injectable()
export class ReportsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  async summary(organisationId: string, query: Record<string, string | undefined>) {
    const q = parse(z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional(), pipelineId: z.uuid().optional() }), query);
    const to = q.to ?? new Date();
    const from = q.from ?? new Date(to.getTime() - 30 * DAY);
    if (to <= from) throw new BadRequestException("'to' must be after 'from'");
    if (to.getTime() - from.getTime() > 400 * DAY) throw new BadRequestException("Choose a range of 400 days or less");

    const org = await this.db.client.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { timezone: true } });
    const pipeline = await this.db.client.pipeline.findFirst({
      where: { organisationId, ...(q.pipelineId ? { id: q.pipelineId } : { isDefault: true }) },
      include: { stages: { orderBy: { position: "asc" } } },
    });
    if (!pipeline) throw new BadRequestException("Pipeline not found");
    const created = { gte: from, lt: to };
    const leadWhere = { organisationId, deletedAt: null, createdAt: created };

    const [bySourceStatus, byOwnerStatus, spends, apptByStatus, taskStats, funnelRows, daily, firstContact, lostReasons, feedbackSent, feedbackRatings] = await Promise.all([
      this.db.client.lead.groupBy({ by: ["source", "status"], where: leadWhere, _count: { _all: true } }),
      this.db.client.lead.groupBy({ by: ["assignedUserId", "status"], where: leadWhere, _count: { _all: true } }),
      this.db.client.sourceSpend.findMany({ where: { organisationId, month: { gte: new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1)), lt: to } } }),
      this.db.client.appointment.groupBy({ by: ["status"], where: { organisationId, startsAt: created }, _count: { _all: true } }),
      this.db.client.$queryRaw<Array<{ completed: bigint; on_time: bigint; overdue_open: bigint }>>`
        SELECT count(*) FILTER (WHERE status = 'COMPLETED' AND "completedAt" >= ${from} AND "completedAt" < ${to}) AS completed,
               count(*) FILTER (WHERE status = 'COMPLETED' AND "completedAt" >= ${from} AND "completedAt" < ${to} AND "completedAt" <= "dueAt") AS on_time,
               count(*) FILTER (WHERE status = 'OPEN' AND "dueAt" < now()) AS overdue_open
        FROM "FollowUpTask" WHERE "organisationId" = ${organisationId}::uuid`,
      // Funnel, computed in the database: for each lead of the period in this pipeline, the furthest
      // non-lost stage it ever reached (stage history plus current stage), counted per stage position.
      this.db.client.$queryRaw<Array<{ pos: number | null; leads: bigint; lost: bigint }>>`
        WITH stages AS (
          SELECT id, outcome, (row_number() OVER (ORDER BY position) - 1)::int AS pos
          FROM "LeadStage" WHERE "pipelineId" = ${pipeline.id}::uuid AND outcome <> 'LOST'
        ), period_leads AS (
          SELECT l.id, l."stageId", s.outcome = 'LOST' AS lost
          FROM "Lead" l JOIN "LeadStage" s ON s.id = l."stageId"
          WHERE l."organisationId" = ${organisationId}::uuid AND l."deletedAt" IS NULL
            AND l."createdAt" >= ${from} AND l."createdAt" < ${to} AND s."pipelineId" = ${pipeline.id}::uuid
        ), furthest AS (
          SELECT pl.id, pl.lost, (
            SELECT max(st.pos) FROM stages st
            WHERE st.id = pl."stageId" OR st.id::text IN (
              SELECT e."toValue" FROM "LeadEvent" e
              WHERE e."organisationId" = ${organisationId}::uuid AND e."leadId" = pl.id AND e."eventType" IN ('CREATED', 'STAGE_CHANGED'))
          ) AS pos
          FROM period_leads pl
        )
        SELECT pos, count(*) AS leads, count(*) FILTER (WHERE lost) AS lost FROM furthest GROUP BY pos`,
      // Daily counts bucketed in the organisation's timezone (timestamps are stored in UTC).
      this.db.client.$queryRaw<Array<{ day: Date; leads: bigint; converted: bigint }>>`
        SELECT date_trunc('day', ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${org.timezone}) AS day,
               count(*) AS leads, count(*) FILTER (WHERE status = 'CONVERTED') AS converted
        FROM "Lead" WHERE "organisationId" = ${organisationId}::uuid AND "deletedAt" IS NULL AND "createdAt" >= ${from} AND "createdAt" < ${to}
        GROUP BY 1 ORDER BY 1`,
      // Time from enquiry to first stage move ("first contact"), per lead.
      this.db.client.$queryRaw<Array<{ hours: number | null }>>`
        SELECT EXTRACT(EPOCH FROM (min(e."createdAt") - l."createdAt")) / 3600 AS hours
        FROM "Lead" l LEFT JOIN "LeadEvent" e ON e."leadId" = l.id AND e."eventType" = 'STAGE_CHANGED'
        WHERE l."organisationId" = ${organisationId}::uuid AND l."deletedAt" IS NULL AND l."createdAt" >= ${from} AND l."createdAt" < ${to}
        GROUP BY l.id, l."createdAt"`,
      this.db.client.lead.groupBy({ by: ["lostReasonCode"], where: { ...leadWhere, status: "LOST" }, _count: { _all: true } }),
      this.db.client.feedbackRequest.count({ where: { organisationId, status: { in: ["SENT", "ANSWERED"] }, sentAt: created } }),
      this.db.client.feedbackRequest.groupBy({ by: ["rating"], where: { organisationId, status: "ANSWERED", answeredAt: created }, _count: { _all: true } }),
    ]);

    // ---- Totals and per-source performance (one pass over grouped rows)
    const totals = { leads: 0, open: 0, converted: 0, lost: 0 };
    const sources = new Map<string, { source: string; leads: number; converted: number; lost: number; spendPaise: number }>();
    for (const row of bySourceStatus) {
      const n = row._count._all;
      const s = sources.get(row.source) ?? { source: row.source, leads: 0, converted: 0, lost: 0, spendPaise: 0 };
      s.leads += n; totals.leads += n;
      if (row.status === "CONVERTED") { s.converted += n; totals.converted += n; } else if (row.status === "LOST") { s.lost += n; totals.lost += n; } else totals.open += n;
      sources.set(row.source, s);
    }
    for (const spend of spends) {
      const s = sources.get(spend.source) ?? { source: spend.source, leads: 0, converted: 0, lost: 0, spendPaise: 0 };
      s.spendPaise += Number(spend.amountPaise); sources.set(spend.source, s);
    }
    const bySource = [...sources.values()].map((s) => ({
      ...s, spend: s.spendPaise / 100, conversionRate: pct(s.converted, s.converted + s.lost),
      costPerLead: s.spendPaise && s.leads ? Math.round(s.spendPaise / s.leads) / 100 : null,
      costPerConversion: s.spendPaise && s.converted ? Math.round(s.spendPaise / s.converted) / 100 : null,
    })).sort((a, b) => b.leads - a.leads);

    // ---- Funnel: furthest non-lost stage each lead reached (from its stage history), then suffix sums.
    const funnelStages = pipeline.stages.filter((s) => s.outcome !== "LOST");
    const reachedCount = new Array<number>(funnelStages.length).fill(0);
    let lostInPipeline = 0;
    for (const row of funnelRows) {
      lostInPipeline += Number(row.lost);
      if (row.pos !== null && row.pos < reachedCount.length) reachedCount[row.pos]! += Number(row.leads);
    }
    for (let i = reachedCount.length - 2; i >= 0; i--) reachedCount[i]! += reachedCount[i + 1]!;
    const funnel = funnelStages.map((s, i) => ({ stageId: s.id, name: s.name, outcome: s.outcome, reached: reachedCount[i]!, ofFirst: pct(reachedCount[i]!, reachedCount[0] ?? 0) }));

    // ---- Daily series with zero-filled gaps (day keys are local dates in the org timezone)
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: org.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    const byDay = new Map(daily.map((d) => [d.day.toISOString().slice(0, 10), d]));
    const series: Array<{ date: string; leads: number; converted: number }> = [];
    for (let t = from.getTime(); t < to.getTime(); t += DAY) {
      const key = fmt.format(new Date(t));
      if (series.at(-1)?.date === key) continue;
      const row = byDay.get(key);
      series.push({ date: key, leads: Number(row?.leads ?? 0), converted: Number(row?.converted ?? 0) });
    }

    // ---- Team
    const owners = new Map<string | null, { leads: number; converted: number; lost: number }>();
    for (const row of byOwnerStatus) {
      const o = owners.get(row.assignedUserId) ?? { leads: 0, converted: 0, lost: 0 };
      o.leads += row._count._all;
      if (row.status === "CONVERTED") o.converted += row._count._all; else if (row.status === "LOST") o.lost += row._count._all;
      owners.set(row.assignedUserId, o);
    }
    const users = await this.db.client.user.findMany({ where: { id: { in: [...owners.keys()].filter((k): k is string => Boolean(k)) } }, select: { id: true, fullName: true } });
    const nameOf = new Map(users.map((u) => [u.id, u.fullName]));
    const team = [...owners.entries()].map(([id, o]) => ({ userId: id, name: id ? nameOf.get(id) ?? "Former member" : "Unassigned", ...o, conversionRate: pct(o.converted, o.converted + o.lost) })).sort((a, b) => b.leads - a.leads);

    // ---- Response time and appointments
    const hours = firstContact.map((r) => (r.hours === null ? null : Number(r.hours))).filter((h): h is number => h !== null && h >= 0);
    const appt = Object.fromEntries(apptByStatus.map((a) => [a.status, a._count._all])) as Record<string, number>;
    const done = appt.COMPLETED ?? 0, missed = appt.NO_SHOW ?? 0;
    const tasks = taskStats[0]!;

    return {
      range: { from, to, timezone: org.timezone },
      note: "Conversions are recorded outcomes (leads moved to a Won stage), not estimated attribution.",
      totals: { ...totals, conversionRate: pct(totals.converted, totals.converted + totals.lost) },
      bySource, pipeline: { id: pipeline.id, name: pipeline.name, lost: lostInPipeline, funnel }, series, team,
      responseTime: { contacted: hours.length, notYetContacted: firstContact.length - hours.length, medianHours: median(hours), within24h: pct(hours.filter((h) => h <= 24).length, firstContact.length) },
      appointments: { booked: Object.values(appt).reduce((a, b) => a + b, 0), completed: done, noShow: missed, cancelled: appt.CANCELLED ?? 0, showRate: pct(done, done + missed) },
      followUps: { completed: Number(tasks.completed), completedOnTime: pct(Number(tasks.on_time), Number(tasks.completed)), overdueNow: Number(tasks.overdue_open) },
      // Why leads of the period were lost; "NOT_RECORDED" covers leads lost before reasons were asked.
      lostReasons: lostReasons.map((r) => ({ reason: r.lostReasonCode ?? "NOT_RECORDED", leads: r._count._all })).sort((a, b) => b.leads - a.leads),
      // Customer feedback requested and answered in the period (1-5 stars).
      feedback: (() => {
        const answered = feedbackRatings.reduce((n, r) => n + r._count._all, 0);
        const stars = feedbackRatings.reduce((n, r) => n + (r.rating ?? 0) * r._count._all, 0);
        return { sent: feedbackSent, answered, responseRate: pct(answered, feedbackSent), average: answered ? Math.round((stars / answered) * 10) / 10 : null,
          distribution: [1, 2, 3, 4, 5].map((s) => ({ stars: s, count: feedbackRatings.find((r) => r.rating === s)?._count._all ?? 0 })) };
      })(),
    };
  }

  /** Scores for up to 500 open leads (optionally one pipeline). Five batched queries, then O(1) lookups per lead. */
  async leadScores(organisationId: string, pipelineId?: string) {
    if (pipelineId && !z.uuid().safeParse(pipelineId).success) throw new BadRequestException("Invalid pipeline");
    const since = new Date(Date.now() - 180 * DAY);
    const leads = await this.db.client.lead.findMany({
      where: { organisationId, deletedAt: null, status: "OPEN", ...(pipelineId ? { stage: { pipelineId } } : {}) },
      select: { id: true, source: true, priority: true, createdAt: true, assignedUserId: true }, orderBy: { createdAt: "desc" }, take: 500,
    });
    const ids = leads.map((l) => l.id);
    const [sourceStats, moves, appts, overdue] = await Promise.all([
      this.db.client.lead.groupBy({ by: ["source", "status"], where: { organisationId, deletedAt: null, createdAt: { gte: since }, status: { in: ["CONVERTED", "LOST"] } }, _count: { _all: true } }),
      this.db.client.leadEvent.groupBy({ by: ["leadId"], where: { organisationId, leadId: { in: ids }, eventType: "STAGE_CHANGED" }, _count: { _all: true } }),
      this.db.client.appointment.groupBy({ by: ["leadId", "status"], where: { organisationId, leadId: { in: ids } }, _count: { _all: true } }),
      this.db.client.followUpTask.groupBy({ by: ["leadId"], where: { organisationId, leadId: { in: ids }, status: "OPEN", dueAt: { lt: new Date() } }, _count: { _all: true } }),
    ]);
    const won = new Map<string, number>(), closed = new Map<string, number>();
    for (const s of sourceStats) { closed.set(s.source, (closed.get(s.source) ?? 0) + s._count._all); if (s.status === "CONVERTED") won.set(s.source, (won.get(s.source) ?? 0) + s._count._all); }
    const movesBy = new Map(moves.map((m) => [m.leadId, m._count._all]));
    const overdueBy = new Map(overdue.map((o) => [o.leadId, o._count._all]));
    const apptBy = new Map<string, { upcoming: number; completed: number; noShow: number }>();
    for (const a of appts) {
      if (!a.leadId) continue;
      const x = apptBy.get(a.leadId) ?? { upcoming: 0, completed: 0, noShow: 0 };
      if (a.status === "COMPLETED") x.completed += a._count._all; else if (a.status === "NO_SHOW") x.noShow += a._count._all; else if (a.status !== "CANCELLED") x.upcoming += a._count._all;
      apptBy.set(a.leadId, x);
    }
    const now = Date.now();
    return Object.fromEntries(leads.map((l) => [l.id, scoreLead({
      priority: l.priority, ageDays: (now - l.createdAt.getTime()) / DAY, stageMoves: movesBy.get(l.id) ?? 0, assigned: Boolean(l.assignedUserId),
      // Laplace smoothing: a source with no history scores as 50%.
      sourceWinRate: ((won.get(l.source) ?? 0) + 1) / ((closed.get(l.source) ?? 0) + 2),
      appointments: apptBy.get(l.id) ?? { upcoming: 0, completed: 0, noShow: 0 }, overdueTasks: overdueBy.get(l.id) ?? 0,
    })]));
  }

  /**
   * AI insights from the report numbers. Only aggregates are sent to Claude: no customer
   * names, phone numbers or emails, and team members are anonymised as "Team member A, B…".
   */
  async insights(ctx: Ctx, query: Record<string, string | undefined>) {
    const { organisationId } = ctx;
    const summary = await this.summary(organisationId, query);
    await this.claimAiQuota(ctx);
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const anonymised = {
      period: { from: summary.range.from, to: summary.range.to },
      totals: summary.totals, bySource: summary.bySource.map(({ spendPaise: _p, ...s }) => s),
      funnel: summary.pipeline.funnel.map(({ name, reached, ofFirst }) => ({ stage: name, reached, percentOfFirst: ofFirst })), lostInPipeline: summary.pipeline.lost,
      team: summary.team.map((t, i) => ({ member: t.userId ? `Team member ${letters[i % 26]}` : "Unassigned", leads: t.leads, won: t.converted, lost: t.lost, winRate: t.conversionRate })),
      responseTime: summary.responseTime, appointments: summary.appointments, followUps: summary.followUps,
      dailyLeads: summary.series.map((d) => d.leads),
    };
    try {
      return { ...(await generateInsights(anonymised)), generatedAt: new Date().toISOString() };
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new ServiceUnavailableException("AI insights are not set up: add ANTHROPIC_API_KEY to the API server's environment.");
      if (e instanceof Anthropic.RateLimitError) throw new ServiceUnavailableException("AI insights are busy. Try again in a minute.");
      if (e instanceof Anthropic.APIError) throw new ServiceUnavailableException(`AI insights failed (${e.status ?? "network"}). Try again later.`);
      // e.g. no credentials found at all (client construction)
      if (e instanceof Anthropic.AnthropicError) throw new ServiceUnavailableException("AI insights are not set up: add ANTHROPIC_API_KEY to the API server's environment.");
      throw e;
    }
  }

  /**
   * Counts this request against the organisation's daily AI quota, or refuses it. The count is the
   * day's "report.insights_requested" audit entries, read and written under a per-organisation lock,
   * so parallel requests cannot exceed the limit. A request counts even if the model call then fails.
   */
  private async claimAiQuota(ctx: Ctx) {
    const limit = aiDailyLimit();
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const used = await this.db.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${ctx.organisationId}:ai-quota`}, 0))`;
      const count = await tx.auditLog.count({ where: { organisationId: ctx.organisationId, action: "report.insights_requested", createdAt: { gte: dayStart } } });
      if (count >= limit) return count;
      await this.audit.record(ctx, { action: "report.insights_requested", objectType: "Organisation", objectId: ctx.organisationId, metadata: { dailyLimit: limit } }, tx);
      return count;
    });
    if (used >= limit) {
      throw new HttpException(limit ? `Your organisation has used today's ${limit} AI insight requests. The limit resets at midnight UTC.` : "AI insights are turned off for this server.", HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  listSpend(organisationId: string) {
    return this.db.client.sourceSpend.findMany({ where: { organisationId }, orderBy: [{ month: "desc" }, { source: "asc" }], take: 240 })
      .then((rows) => rows.map((r) => ({ id: r.id, source: r.source, month: r.month.toISOString().slice(0, 7), amount: Number(r.amountPaise) / 100 })));
  }

  /** Set (or clear with 0) the spend for one source in one month. Amount in rupees, stored as integer paise. */
  async setSpend(ctx: Ctx, input: unknown) {
    const data = parse(z.object({ source: z.string().trim().min(1).max(80), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM"), amount: z.number().min(0).max(1e10) }), input);
    const month = new Date(`${data.month}-01T00:00:00Z`);
    const amountPaise = BigInt(Math.round(data.amount * 100));
    const where = { organisationId_source_month: { organisationId: ctx.organisationId, source: data.source, month } };
    if (amountPaise === 0n) await this.db.client.sourceSpend.deleteMany({ where: { organisationId: ctx.organisationId, source: data.source, month } });
    else await this.db.client.sourceSpend.upsert({ where, create: { organisationId: ctx.organisationId, source: data.source, month, amountPaise }, update: { amountPaise } });
    await this.audit.record(ctx, { action: "spend.set", objectType: "SourceSpend", metadata: { source: data.source, month: data.month } });
    return { source: data.source, month: data.month, amount: data.amount };
  }
}
