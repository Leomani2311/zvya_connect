"use client";

import Link from "next/link";
import { FormEvent, useState } from "react";
import { ArrowLeft, HeartPulse } from "lucide-react";
import { api } from "@/lib/api";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try { await api("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email }) }); setMessage("If an account matches this email, a password reset link will be sent."); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to submit the request"); }
    finally { setBusy(false); }
  }
  return <main className="login-screen"><aside className="login-aside"><div className="brand"><span className="brand-mark"><HeartPulse size={18} /></span><span className="brand-name">zyva connect</span></div><div className="login-copy"><h1>Get back to your workspace.</h1><p>We will send a time-limited reset link if an account matches your email.</p></div><div style={{ color: "#0369a1", fontSize: 11 }}>A ZyvaCare product · Built for healthcare teams</div></aside><section className="login-main"><div className="login-card"><div className="eyebrow">Account recovery</div><h2>Reset your password</h2><p>Enter the work email address on your account.</p><form onSubmit={submit}><div className="field"><label htmlFor="email">Work email</label><input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></div>{error && <div className="form-message" role="alert">{error}</div>}{message && <div className="form-message success" role="status">{message}</div>}<button className="button wide" disabled={busy}>{busy ? "Sending…" : "Send reset link"}</button></form><div className="login-foot"><Link href="/login" style={{ color: "#0284c7", textDecoration: "none" }}><ArrowLeft size={12} style={{ verticalAlign: "middle", marginRight: 4 }} />Back to sign in</Link></div></div></section></main>;
}
