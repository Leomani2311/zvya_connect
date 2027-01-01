"use client";
import { FormEvent, useEffect, useState } from "react";
import { Star } from "lucide-react";
import { OrgMark } from "@/components/logo";
import { api } from "@/lib/api";

type Info = { business: string; firstName: string | null; state: "OPEN" | "ANSWERED" | "EXPIRED"; rating: number | null };
const WORDS = ["", "Very poor", "Poor", "Okay", "Good", "Excellent"];

/** The page a customer reaches from a feedback email (/feedback?id=…&t=…). Static export: one page, link in the query. */
export default function FeedbackPage() {
  const [link, setLink] = useState<{ id: string; t: string } | null>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [rating, setRating] = useState(0);
  const [hover, setHover] = useState(0);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ reviewUrl: string | null } | null>(null);
  const [error, setError] = useState("");

  useEffect(() => { const q = new URLSearchParams(window.location.search); setLink({ id: q.get("id") ?? "", t: q.get("t") ?? "" }); }, []);
  useEffect(() => {
    if (!link) return;
    if (!/^[0-9a-f-]{36}$/.test(link.id) || !link.t) { setError("This feedback link isn't complete. Open it from the email again."); return; }
    api<Info>(`/public/feedback/${link.id}?t=${encodeURIComponent(link.t)}`).then(setInfo).catch((e) => setError(e instanceof Error ? e.message : "This feedback link isn't valid"));
  }, [link]);

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!link || !rating) return;
    setBusy(true); setError("");
    try { setDone(await api<{ reviewUrl: string | null }>(`/public/feedback/${link.id}`, { method: "POST", body: JSON.stringify({ t: link.t, rating, ...(comment.trim() ? { comment: comment.trim() } : {}) }) })); }
    catch (err) { setError(err instanceof Error ? err.message : "Couldn't send your feedback"); } finally { setBusy(false); }
  }
  const shown = hover || rating;

  return <main className="public-capture">
    <div className="public-card">
      {info && <div className="public-brand"><OrgMark name={info.business} size={28} /><span>{info.business}</span></div>}
      {error && !info ? <><h1 className="feedback-title">Feedback</h1><p className="muted">{error}</p></>
      : !info ? <span className="skeleton" style={{ height: 16, width: "60%" }} />
      : done ? <div className="feedback-done">
          <h1 className="feedback-title">Thank you{info.firstName ? `, ${info.firstName}` : ""}</h1>
          <p className="muted">Your feedback has gone to the {info.business} team.</p>
          {done.reviewUrl && <><p>Would you share your experience on Google too? It helps others find us.</p><a className="button" href={done.reviewUrl} target="_blank" rel="noreferrer">Write a Google review</a></>}
        </div>
      : info.state === "ANSWERED" ? <><h1 className="feedback-title">Thanks, we have your feedback</h1><p className="muted">You rated us {info.rating} out of 5.</p></>
      : info.state === "EXPIRED" ? <><h1 className="feedback-title">This link has expired</h1><p className="muted">Feedback links work for 30 days. You can still reply to the email to reach the team.</p></>
      : <form onSubmit={(e) => void send(e)} className="feedback-form">
          <h1 className="feedback-title">How did we do{info.firstName ? `, ${info.firstName}` : ""}?</h1>
          <p className="muted">Rate your experience with {info.business}.</p>
          <div className="star-row" role="radiogroup" aria-label="Rating, 1 to 5 stars" onMouseLeave={() => setHover(0)}>
            {[1, 2, 3, 4, 5].map((n) => <button type="button" key={n} role="radio" aria-checked={rating === n} aria-label={`${n} star${n === 1 ? "" : "s"}: ${WORDS[n]}`} className={`star-button ${n <= shown ? "on" : ""}`} onMouseEnter={() => setHover(n)} onFocus={() => setHover(n)} onBlur={() => setHover(0)} onClick={() => setRating(n)}><Star size={32} /></button>)}
          </div>
          <div className="star-word" aria-live="polite">{shown ? WORDS[shown] : "Choose a rating"}</div>
          {rating > 0 && <div className="field"><label htmlFor="fb-comment">{rating <= 3 ? "What could we have done better?" : "Anything you'd like to add?"} <span className="muted">(optional)</span></label><textarea id="fb-comment" rows={4} maxLength={2000} value={comment} onChange={(e) => setComment(e.target.value)} /></div>}
          {error && <div className="error-box" role="alert">{error}</div>}
          <button className="button wide" disabled={busy || !rating}>{busy ? "Sending…" : "Send feedback"}</button>
          <p className="public-note">Your answer is shared only with {info.business}.</p>
        </form>}
    </div>
  </main>;
}
