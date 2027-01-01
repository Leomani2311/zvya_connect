"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useState } from "react";
import { ArrowRight } from "lucide-react";
import { api } from "@/lib/api";
import { AuthAside } from "@/components/auth-aside";

const demoEnabled = process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_DEMO_LOGIN_ENABLED === "true";
const demoEmail = "superadmin@zyvacare.com";
const demoPassword = "ZyvaDemo!2026";

type Challenge = { mfaToken: string; mfaRequired?: true; mfaSetupRequired?: true };
type Setup = { qrDataUrl: string; secret: string };

export default function PlatformLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mfaToken, setMfaToken] = useState("");
  const [setup, setSetup] = useState<Setup | null>(null);
  const [code, setCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      const result = await api<Challenge>("/platform/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
      setMfaToken(result.mfaToken); setPassword("");
      if (result.mfaSetupRequired) setSetup(await api<Setup>("/platform/auth/mfa/setup", { method: "POST", body: JSON.stringify({ mfaToken: result.mfaToken }) }));
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to sign in"); }
    finally { setBusy(false); }
  }

  async function submitSecondFactor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      if (setup) {
        const result = await api<{ recoveryCodes: string[] }>("/platform/auth/mfa/enable", { method: "POST", body: JSON.stringify({ mfaToken, code: code.trim() }) });
        setRecoveryCodes(result.recoveryCodes); setSetup(null);
      } else {
        await api("/platform/auth/mfa/verify", { method: "POST", body: JSON.stringify({ mfaToken, code: code.trim() }) });
        router.replace("/platform");
      }
      setCode("");
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to verify"); setCode(""); }
    finally { setBusy(false); }
  }

  return <main className="login-screen">
    <AuthAside title={<>Platform access, <em>carefully</em> managed.</>} text="Superadmin sign-in is separate from organisation workspace sign-in and always requires two-step verification." points={["Platform-wide access is audited", "Authenticator verification is required", "Demo access is development-only"]} />
    <section className="login-main"><div className="login-card">
      {recoveryCodes ? <>
        <div className="eyebrow">Save your recovery codes</div><h2>Two-step verification is on</h2>
        <p>These codes are shown once. Save them before continuing.</p>
        <pre className="form-message">{recoveryCodes.join("\n")}</pre>
        <button className="button wide" onClick={() => router.replace("/platform")}>I saved my codes</button>
      </> : mfaToken ? <>
        <div className="eyebrow">Two-step verification</div><h2>{setup ? "Set up your authenticator" : "Enter your code"}</h2>
        {setup && <><p>Scan this QR code with an authenticator app, then enter its 6-digit code.</p><img src={setup.qrDataUrl} alt="Authenticator setup QR code" width={220} height={220} /><p>Can’t scan? Enter this key manually: <strong>{setup.secret}</strong></p></>}
        <form onSubmit={submitSecondFactor}>
          <div className="field"><label htmlFor="platform-code">Authenticator code</label><input id="platform-code" autoFocus autoComplete="one-time-code" inputMode="numeric" required maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456" /></div>
          {error && <div className="form-message" role="alert">{error}</div>}
          <button className="button wide" disabled={busy}>{busy ? "Checking…" : <>Verify <ArrowRight size={15} /></>}</button>
        </form>
      </> : <>
        <div className="eyebrow">Superadmin</div><h2>Platform sign in</h2><p>Use your verified platform admin account.</p>
        <form onSubmit={submitPassword}>
          <div className="field"><label htmlFor="platform-email">Work email</label><input id="platform-email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="admin@zyvacare.com" /></div>
          <div className="field"><label htmlFor="platform-password">Password</label><input id="platform-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" /></div>
          {demoEnabled && <button type="button" className="demo-fill" onClick={() => { setEmail(demoEmail); setPassword(demoPassword); }}>Fill demo superadmin</button>}
          {error && <div className="form-message" role="alert">{error}</div>}
          <button className="button wide" disabled={busy}>{busy ? "Signing in…" : <>Sign in <ArrowRight size={15} /></>}</button>
        </form>
        <div className="login-foot"><Link href="/login">Back to workspace sign in</Link></div>
      </>}
    </div></section>
  </main>;
}
