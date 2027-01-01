"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { MessageSquareHeart } from "lucide-react";
import { Stars } from "@/components/stars";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Settings = {
  enabled: boolean; templateId: string | null;
  leadWon: boolean; leadWonDelayHours: number; appointmentCompleted: boolean; appointmentDelayHours: number;
  leadLost: boolean; leadLostDelayHours: number; followUpDone: boolean; followUpDelayHours: number;
  cooldownDays: number; lowRatingMax: number; reviewUrl: string | null;
};
type Template = { id: string; name: string; channel: string; body: string; subject: string | null };
type Answer = { id: string; trigger: string; rating: number; comment: string | null; answeredAt: string; followUpTaskId: string | null; customer: { id: string; fullName: string } | null };
type Feedback = { summary: { sent: number; answered: number; responseRate: number | null; average: number | null; distribution: Array<{ stars: number; count: number }> }; data: Answer[] };

const TRIGGERS = [
  ["leadWon", "leadWonDelayHours", "Lead won", "When a lead moves to a won stage"],
  ["appointmentCompleted", "appointmentDelayHours", "Appointment completed", "When an appointment is marked completed"],
  ["followUpDone", "followUpDelayHours", "Follow-up done", "When a follow-up with a customer is marked done"],
  ["leadLost", "leadLostDelayHours", "Lead lost", "A short question on what could be better. Never sent for spam or duplicates"],
] as const;
const DELAYS = [[0, "Straight away"], [1, "1 hour later"], [2, "2 hours later"], [4, "4 hours later"], [24, "1 day later"], [48, "2 days later"], [72, "3 days later"], [168, "1 week later"]] as const;
const TRIGGER_LABEL: Record<string, string> = { LEAD_WON: "Lead won", LEAD_LOST: "Lead lost", APPOINTMENT_COMPLETED: "Appointment", FOLLOW_UP_DONE: "Follow-up" };
const hasLink = (t: Template) => /\{\{\s*feedback_link\s*\}\}/.test(`${t.subject ?? ""} ${t.body}`);

export default function FeedbackSettingsPage() {
  const orgId = useOrganisationId();
  const base = `/organisations/${orgId}`;
  const [settings, setSettings] = useState<Settings | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [filter, setFilter] = useState<"" | "low" | "high">("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      const [s, t] = await Promise.all([api<Settings>(`/organisations/${orgId}/feedback/settings`), api<Template[]>(`/organisations/${orgId}/messaging/templates?sendable=true`)]);
      setSettings(s); setTemplates(t.filter((x) => x.channel === "EMAIL" && hasLink(x)));
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load"); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (orgId) api<Feedback>(`/organisations/${orgId}/feedback?days=90${filter ? `&rating=${filter}` : ""}`).then(setFeedback).catch(() => setFeedback(null)); }, [orgId, filter]);

  async function save(next: Settings) {
    setBusy(true); setError(""); setSaved("");
    try { setSettings(await api<Settings>(`${base}/feedback/settings`, { method: "PUT", body: JSON.stringify(next) })); setSaved("Saved"); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to save"); } finally { setBusy(false); }
  }
  async function addTemplate() {
    setBusy(true); setError("");
    try { const t = await api<{ id: string }>(`${base}/feedback/template`, { method: "POST" }); await load(); setSettings((s) => s && { ...s, templateId: t.id }); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to add the template"); } finally { setBusy(false); }
  }
  const s = settings;
  const set = (patch: Partial<Settings>) => { if (s) { setSettings({ ...s, ...patch }); setSaved(""); } };
  const maxCount = Math.max(1, ...(feedback?.summary.distribution.map((d) => d.count) ?? [1]));

  return <AppShell section="Customer feedback">
    <div className="page-head">
      <div><h1>Customer feedback</h1><p>Ask customers how it went after a sale, appointment or follow-up. Low ratings become a follow-up for your team, and happy customers are invited to leave a Google review.</p></div>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    {feedback && feedback.summary.sent > 0 && <div className="metric-grid">
      <div className="metric-card"><span className="metric-label">Average rating</span><strong className="metric-value">{feedback.summary.average ?? "—"}</strong><span className="metric-note">{feedback.summary.average !== null ? <Stars value={feedback.summary.average} /> : "No answers yet"}</span></div>
      <div className="metric-card"><span className="metric-label">Answers</span><strong className="metric-value">{feedback.summary.answered}</strong><span className="metric-note">Last 90 days</span></div>
      <div className="metric-card"><span className="metric-label">Response rate</span><strong className="metric-value">{feedback.summary.responseRate === null ? "—" : `${feedback.summary.responseRate}%`}</strong><span className="metric-note">{feedback.summary.sent} emails sent</span></div>
      <div className="metric-card"><span className="metric-label">Ratings</span><ul className="star-bars">{[...feedback.summary.distribution].reverse().map((d) => <li key={d.stars}><span>{d.stars}</span><span className="star-bar"><span style={{ width: `${(d.count / maxCount) * 100}%` }} /></span><span>{d.count}</span></li>)}</ul></div>
    </div>}

    {!s ? <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div> : <div className="feedback-grid">
      <section className="panel">
        <div className="feedback-switch">
          <div><div className="panel-title">Send feedback requests</div><div className="panel-description">{s.enabled ? "On: customers are emailed after each close you pick below." : "Off: nothing is sent."}</div></div>
          <label className="switch"><input type="checkbox" checked={s.enabled} disabled={busy || (!s.enabled && !s.templateId)} onChange={(e) => void save({ ...s, enabled: e.target.checked })} /><span aria-hidden="true" /><span className="sr-only">Send feedback requests</span></label>
        </div>

        <div className="field"><label htmlFor="fb-template">Email</label>
          {templates.length ? <select id="fb-template" className="select-control" value={s.templateId ?? ""} onChange={(e) => set({ templateId: e.target.value || null })}><option value="">Choose a template</option>{templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
            : <div className="form-message info">No email template has a feedback link yet. <button type="button" className="chip-button" disabled={busy} onClick={() => void addTemplate()}>Add the &quot;How did we do?&quot; email</button></div>}
          <span className="form-hint">A published email template containing {"{{feedback_link}}"}. Edit its wording in <Link className="customer-link" href="/settings/templates">Templates</Link>.</span>
        </div>

        <div className="panel-title" style={{ margin: "8px 0 4px" }}>When to ask</div>
        <ul className="trigger-list">{TRIGGERS.map(([on, delay, label, hint]) => <li key={on}>
          <label className="trigger-toggle"><input type="checkbox" checked={s[on]} onChange={(e) => set({ [on]: e.target.checked } as Partial<Settings>)} /><span><strong>{label}</strong><small>{hint}</small></span></label>
          <select aria-label={`${label}: when`} className="select-control compact" disabled={!s[on]} value={s[delay]} onChange={(e) => set({ [delay]: Number(e.target.value) } as Partial<Settings>)}>{DELAYS.map(([h, l]) => <option key={h} value={h}>{l}</option>)}{!DELAYS.some(([h]) => h === s[delay]) && <option value={s[delay]}>{s[delay]} hours later</option>}</select>
        </li>)}</ul>

        <div className="field-row">
          <div className="field"><label htmlFor="fb-cool">Ask the same customer at most</label><select id="fb-cool" className="select-control" value={s.cooldownDays} onChange={(e) => set({ cooldownDays: Number(e.target.value) })}>{[[0, "Every time"], [7, "Once a week"], [30, "Once a month"], [90, "Once in 3 months"]].map(([d, l]) => <option key={d} value={d}>{l}</option>)}</select></div>
          <div className="field"><label htmlFor="fb-low">Follow up on ratings of</label><select id="fb-low" className="select-control" value={s.lowRatingMax} onChange={(e) => set({ lowRatingMax: Number(e.target.value) })}>{[[0, "Never"], [1, "1 star"], [2, "2 stars or less"], [3, "3 stars or less"], [4, "4 stars or less"]].map(([d, l]) => <option key={d} value={d}>{l}</option>)}</select></div>
        </div>
        <div className="field"><label htmlFor="fb-review">Google review link</label><input id="fb-review" type="url" maxLength={500} value={s.reviewUrl ?? ""} onChange={(e) => set({ reviewUrl: e.target.value || null })} placeholder="https://g.page/r/…/review" /><span className="form-hint">Shown to customers who rate 4 or 5 stars. Find it in your Google Business Profile under &quot;Ask for reviews&quot;.</span></div>
        <div className="form-actions"><button className="button" disabled={busy} onClick={() => void save(s)}>{busy ? "Saving…" : "Save"}</button>{saved && <span className="saved-note">{saved}</span>}</div>
        <p className="form-hint">Only customers with an email address who haven&apos;t opted out of email are asked. Links work for 30 days.</p>
      </section>

      <section className="panel flush">
        <div className="panel-heading padded" style={{ flexWrap: "wrap", gap: 8 }}><div><div className="panel-title">Latest answers</div><div className="panel-description">Last 90 days</div></div>
          <div className="segmented" role="group" aria-label="Show">{([["", "All"], ["low", "Low"], ["high", "4–5 stars"]] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>)}</div></div>
        {feedback?.data.length ? <ul className="answer-list">{feedback.data.map((a) => <li key={a.id}>
          <div className="answer-head"><Stars value={a.rating} /><span className="plain-meta">{TRIGGER_LABEL[a.trigger]} · {new Date(a.answeredAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}</span></div>
          {a.customer ? <Link className="plain-title customer-link" href={`/customers/view?id=${a.customer.id}`}>{a.customer.fullName}</Link> : <span className="plain-title">Deleted customer</span>}
          {a.comment && <p className="answer-comment">{a.comment}</p>}
          {a.followUpTaskId && <Link className="toolbar-link" href="/tasks">Follow-up created</Link>}
        </li>)}</ul> : <div className="empty"><div className="empty-icon"><MessageSquareHeart size={17} /></div><strong>No answers yet</strong><p>{s.enabled ? "Answers appear here as customers reply." : "Turn on feedback requests to start hearing from customers."}</p></div>}
      </section>
    </div>}
  </AppShell>;
}
