"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";

type Me = { user: { email: string; mfaEnabled: boolean; recoveryCodesLeft: number } };
type Setup = { secret: string; otpauthUrl: string; qrDataUrl: string };

export default function SecurityPage() {
  const [me, setMe] = useState<Me | null>(null);
  const [setup, setSetup] = useState<Setup | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => setMe(await api<Me>("/auth/me")), []);
  useEffect(() => { void load().catch((e) => setError(e.message)); }, [load]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError("");
    try { await action(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); }
  }
  const start = () => run(async () => { setSetup(await api<Setup>("/auth/mfa/setup", { method: "POST" })); setCode(""); });
  const enable = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    const result = await api<{ recoveryCodes: string[] }>("/auth/mfa/enable", { method: "POST", body: JSON.stringify({ code }) });
    setRecoveryCodes(result.recoveryCodes); setSetup(null); setCode(""); await load();
  }); };
  const disable = (e: FormEvent) => { e.preventDefault(); void run(async () => {
    await api("/auth/mfa/disable", { method: "POST", body: JSON.stringify({ code }) }); setCode(""); setRecoveryCodes(null); await load();
  }); };

  return <AppShell section="Security">
    <div className="page-head"><div><div className="eyebrow">Your account</div><h1>Security</h1><p className="subhead">Two-step verification asks for a code from your phone after your password, so a stolen password alone cannot open your workspace. Strongly recommended for owners and admins.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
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
        <form className="form-actions" onSubmit={disable} style={{ marginTop: 12 }}>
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
  </AppShell>;
}
