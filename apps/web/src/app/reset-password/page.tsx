"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { HeartPulse } from "lucide-react";
import { api } from "@/lib/api";

export default function ResetPasswordPage() {
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => setToken(new URLSearchParams(window.location.search).get("token") ?? ""), []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try { await api("/auth/reset-password", { method: "POST", body: JSON.stringify({ token, password }) }); setMessage("Password updated. All existing sessions were signed out."); }
    catch (e) { setError(e instanceof Error ? e.message : "This reset link is invalid or expired"); }
    finally { setBusy(false); }
  }
  return <main className="login-screen"><aside className="login-aside"><div className="brand"><span className="brand-mark"><HeartPulse size={18} /></span><span className="brand-name">zyva connect</span></div><div className="login-copy"><h1>Set a new password.</h1><p>Choose a strong password that you do not use for another account.</p></div><div style={{ color: "#c0dfdb", fontSize: 11 }}>A ZyvaCare product · Built for healthcare teams</div></aside><section className="login-main"><div className="login-card"><div className="eyebrow">Account recovery</div><h2>Choose a new password</h2><p>Use at least 12 characters. This link can be used once.</p><form onSubmit={submit}><div className="field"><label htmlFor="password">New password</label><input id="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={password} onChange={(e) => setPassword(e.target.value)} /></div>{error && <div className="form-message" role="alert">{error}</div>}{message && <div className="form-message success" role="status">{message} <Link href="/login" style={{ color: "#087e80", fontWeight: 700 }}>Sign in</Link></div>}<button className="button wide" disabled={busy || !token || Boolean(message)}>{busy ? "Updating…" : "Update password"}</button></form></div></section></main>;
}
