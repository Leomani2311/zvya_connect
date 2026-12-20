"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { LogOut, Monitor, ShieldCheck } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";

type Me = { user: { email: string; mfaEnabled: boolean; recoveryCodesLeft: number } };
type Setup = { secret: string; otpauthUrl: string; qrDataUrl: string };
type Session = { id: string; createdAt: string; lastSeenAt: string | null; userAgent: string | null; current: boolean };

/** "Chrome on Windows" from a user agent string; good enough to recognise a device. */
function describeDevice(ua: string | null) {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}
const when = (iso: string | null) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";

export default function SecurityPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [password, setPassword] = useState("");
  const [passwords, setPasswords] = useState({ currentPassword: "", newPassword: "", confirm: "" });
  const [sessions, setSessions] = useState<Session[] | null>(null);

  const load = useCallback(async () => {
    const [meResult, sessionList] = await Promise.all([api<Me>("/auth/me"), api<Session[]>("/auth/sessions")]);
    setMe(meResult); setSessions(sessionList);
  }, []);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); }
  }
  const start = () => run(async () => { setSetup(await api<Setup>("/auth/mfa/setup", { method: "POST" })); setCode(""); });
  const enable = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    const result = await api<{ recoveryCodes: string[] }>("/auth/mfa/enable", { method: "POST", body: JSON.stringify({ code }) });
    setRecoveryCodes(result.recoveryCodes); setSetup(null); setCode(""); await load();
  }); };
  const disable = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    await api("/auth/mfa/disable", { method: "POST", body: JSON.stringify({ code, password }) }); setCode(""); setPassword(""); setRecoveryCodes(null); await load();
  }); };
  const changePassword = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    if (passwords.newPassword !== passwords.confirm) throw new Error("The new passwords do not match");
    const result = await api<{ otherSessionsEnded: number }>("/auth/change-password", { method: "POST", body: JSON.stringify({ currentPassword: passwords.currentPassword, newPassword: passwords.newPassword }) });
    setPasswords({ currentPassword: "", newPassword: "", confirm: "" });
    setNotice(result.otherSessionsEnded ? `Password changed. Signed out of ${result.otherSessionsEnded} other ${result.otherSessionsEnded === 1 ? "session" : "sessions"}.` : "Password changed.");
    await load();
  }); };
  const revoke = (id: string) => run(async () => { await api(`/auth/sessions/${id}`, { method: "DELETE" }); await load(); });
  const revokeOthers = () => run(async () => {
    const { revoked } = await api<{ revoked: number }>("/auth/sessions/revoke-others", { method: "POST" });
    setNotice(`Signed out of ${revoked} other ${revoked === 1 ? "session" : "sessions"}.`); await load();
  });

  return <AppShell section="Security">
    <div className="page-head"><div><div className="eyebrow">Your account</div><h1>Security</h1><p className="subhead">Two-step verification asks for a code from your phone after your password, so a stolen password alone cannot open your workspace. Strongly recommended for owners and admins.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="success-text" role="status" style={{ marginBottom: 14 }}>{notice}</div>}
    {recoveryCodes && <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title">Save your recovery codes</div>
      <p className="muted">Each code works once if you lose your phone. They will not be shown again. Store them in a password manager or print them.</p>
      <pre className="code-box" style={{ columns: 2 }}>{recoveryCodes.join("\n")}</pre>
      <div className="form-actions"><button className="button secondary" onClick={() => void navigator.clipboard.writeText(recoveryCodes.join("\n"))}>Copy codes</button><button className="button" onClick={() => setRecoveryCodes(null)}>I have saved them</button></div>
    </section>}
    <section className="panel">
      <div className="panel-heading"><div><div className="panel-title">Two-step verification</div><div className="panel-description">{me?.user.email}</div></div>
        {me && <span className={`badge ${me.user.mfaEnabled ? "green" : "amber"}`}>{me.user.mfaEnabled ? "On" : "Off"}</span>}</div>
      {!me ? <p className="muted">Loading…</p> : me.user.mfaEnabled ? <>
        <p className="muted"><ShieldCheck size={14} style={{ verticalAlign: "middle" }} /> On. {me.user.recoveryCodesLeft} recovery {me.user.recoveryCodesLeft === 1 ? "code" : "codes"} left.</p>
        <p className="muted">To turn it off, enter your password and a code from your app (or a recovery code).</p>
        <form className="form-actions" onSubmit={disable} style={{ marginTop: 12 }}>
          <div className="field" style={{ margin: 0 }}><input aria-label="Password" type="password" autoComplete="current-password" required placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} maxLength={128} /></div>
          <div className="field" style={{ margin: 0 }}><input aria-label="Code to turn off" required placeholder="Code from your app" value={code} onChange={(e) => setCode(e.target.value)} maxLength={20} /></div>
          <button className="button secondary" disabled={busy}>Turn off</button>
        </form>
      </> : setup ? <>
        <div style={{ display: "flex", gap: 20, flexWrap: "wrap", alignItems: "flex-start" }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={setup.qrDataUrl} alt="QR code for your authenticator app" width={180} height={180} style={{ border: "1px solid var(--line)", borderRadius: 10 }} />
          <div style={{ flex: 1, minWidth: 240 }}>
            <p className="muted">1. Scan the QR code with Google Authenticator, Microsoft Authenticator, or a similar app.<br />Can&apos;t scan? Enter this key: <code style={{ wordBreak: "break-all" }}>{setup.secret}</code></p>
            <form onSubmit={enable}><p className="muted">2. Enter the 6-digit code the app shows.</p>
              <div className="form-actions"><div className="field" style={{ margin: 0 }}><input aria-label="6-digit code" autoComplete="one-time-code" inputMode="numeric" pattern="\d{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" /></div>
                <button className="button" disabled={busy}>{busy ? "Checking…" : "Turn on"}</button><button type="button" className="button secondary" onClick={() => setSetup(null)}>Cancel</button></div>
            </form>
          </div>
        </div>
      </> : <button className="button" disabled={busy} onClick={() => void start()}><ShieldCheck size={15} /> Set up two-step verification</button>}
    </section>
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-heading"><div><div className="panel-title">Password</div><div className="panel-description">Changing it signs you out everywhere else.</div></div></div>
      <form onSubmit={changePassword} style={{ maxWidth: 420 }}>
        <div className="field"><label htmlFor="current-password">Current password</label><input id="current-password" type="password" autoComplete="current-password" required maxLength={128} value={passwords.currentPassword} onChange={(e) => setPasswords({ ...passwords, currentPassword: e.target.value })} /></div>
        <div className="field"><label htmlFor="new-password">New password</label><input id="new-password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={passwords.newPassword} onChange={(e) => setPasswords({ ...passwords, newPassword: e.target.value })} /><div className="form-hint">At least 12 characters.</div></div>
        <div className="field"><label htmlFor="confirm-password">Repeat new password</label><input id="confirm-password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={passwords.confirm} onChange={(e) => setPasswords({ ...passwords, confirm: e.target.value })} /></div>
        <div className="form-actions"><button className="button" disabled={busy}>Change password</button></div>
      </form>
    </section>
    <section className="panel" style={{ marginTop: 16 }}>
      <div className="panel-heading"><div><div className="panel-title">Where you are signed in</div><div className="panel-description">Sign out of any device you do not recognise.</div></div>
        {sessions && sessions.length > 1 && <button className="button secondary" disabled={busy} onClick={() => void revokeOthers()}><LogOut size={15} /> Sign out everywhere else</button>}</div>
      {!sessions ? <p className="muted">Loading…</p> : <div className="table-wrap"><table className="table">
        <thead><tr><th>Device</th><th>Signed in</th><th>Last active</th><th aria-label="Actions" /></tr></thead>
        <tbody>{sessions.map((s) => <tr key={s.id}>
          <td><Monitor size={14} style={{ verticalAlign: "middle", marginRight: 6 }} />{describeDevice(s.userAgent)}{s.current && <span className="badge green" style={{ marginLeft: 8 }}>This device</span>}</td>
          <td>{when(s.createdAt)}</td><td>{when(s.lastSeenAt)}</td>
          <td style={{ textAlign: "right" }}>{!s.current && <button className="button secondary" disabled={busy} onClick={() => void revoke(s.id)}>Sign out</button>}</td>
        </tr>)}</tbody>
      </table></div>}
    </section>
  </AppShell>;
}
