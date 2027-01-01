"use client";
import { FormEvent, useEffect, useState } from "react";
import { OrgMark } from "@/components/logo";
import { api, API_URL } from "@/lib/api";

type FormInfo = { name: string; privacyNoticeUrl: string | null; purpose: string; consentText: string; logoVersion: number | null };

export default function CapturePage() {
  // Static export: one page for every organisation, with the form key in the query string (/capture?key=…).
  const [key, setKey] = useState<string | null>(null);
  const [info, setInfo] = useState<FormInfo | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [city, setCity] = useState("");
  const [message, setMessage] = useState("");
  const [utm, setUtm] = useState<Record<string, string> | undefined>(undefined);
  const [contactConsent, setContactConsent] = useState(false); // never pre-ticked
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");

  // ?source= marks a tracked link (e.g. ChatGPT ads); the server only accepts known sources.
  const [source, setSource] = useState<string | undefined>(undefined);
  useEffect(() => { const q = new URLSearchParams(window.location.search); setKey(q.get("key") ?? ""); setSource(q.get("source")?.slice(0, 40) || undefined);
    // Campaign tags on an ad's link (utm_campaign and the like) say which campaign the enquiry came from.
    const tags = Object.fromEntries(["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"].flatMap((k) => { const v = q.get(k)?.trim().slice(0, 100); return v ? [[k, v]] : []; }));
    setUtm(Object.keys(tags).length ? tags : undefined); }, []);

  useEffect(() => {
    if (key === null) return;
    if (!key) { setError("This enquiry form is not available."); return; }
    api<FormInfo>(`/public/lead-capture/${encodeURIComponent(key)}`).then(setInfo).catch(() => setError("This enquiry form is not available."));
  }, [key]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const form = new FormData(e.currentTarget);
    try {
      await api(`/public/lead-capture/${encodeURIComponent(key ?? "")}`, {
        method: "POST",
        body: JSON.stringify({ fullName: name, phone: phone || undefined, email: email || undefined, city: city || undefined, message: message.trim() || undefined, utm, contactConsent, source, website: String(form.get("website") || "") }),
      });
      setDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <main className="public-capture"><section className="public-card">
    <div className="public-brand"><OrgMark name={info?.name ?? "Zyva Connect"} size={28} src={info?.logoVersion ? `${API_URL}/public/lead-capture/${key}/logo?v=${info.logoVersion}` : null} /> {info?.name ?? "Zyva Connect"}</div>
    {done ? <>
      <h1>Thanks for reaching out</h1>
      <p className="muted">Your enquiry has been sent to {info?.name ?? "the organisation"}.</p>
    </> : <>
      <h1>Send an enquiry</h1>
      <p className="muted">{info ? info.purpose : "Leave your contact details and the team can follow up with you."}</p>
      <form onSubmit={submit} className="form-grid">
        <label className="field"><span>Your name</span><input required maxLength={180} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field"><span>Phone</span><input type="tel" maxLength={32} value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
        <label className="field"><span>Email</span><input type="email" maxLength={320} value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="field"><span>City (optional)</span><input maxLength={100} value={city} onChange={(e) => setCity(e.target.value)} /></label>
        <label className="field"><span>How can we help? (optional)</span><textarea rows={3} maxLength={2000} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="What you're looking for, and when" /></label>
        {info && <label className="public-consent" style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
          <input type="checkbox" checked={contactConsent} onChange={(e) => setContactConsent(e.target.checked)} style={{ marginTop: 3 }} />
          <span>{info.consentText} (Optional.)</span>
        </label>}
        <div className="public-honeypot" aria-hidden="true"><label>Leave blank<input tabIndex={-1} autoComplete="off" name="website" /></label></div>
        <button className="button-primary" disabled={busy || !info}>{busy ? "Sending…" : "Send enquiry"}</button>
      </form>
      {error && <p className="error-text">{error}</p>}
      <p className="public-note">
        Enter a phone number or email. Please don&apos;t include sensitive personal details, such as health, financial or identity information.
        {" "}Sending this form does not sign you up for marketing messages unless you tick the box above.
        {info?.privacyNoticeUrl && <> Read how your details are used in the <a href={info.privacyNoticeUrl} target="_blank" rel="noopener noreferrer">privacy notice</a>.</>}
      </p>
    </>}
  </section></main>;
}
