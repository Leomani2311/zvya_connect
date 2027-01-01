"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useEffect, useState } from "react";
import { ArrowRight } from "lucide-react";
import { api } from "@/lib/api";
import { AuthAside } from "@/components/auth-aside";

type LoginResponse = { user: { id: string; fullName: string }; organisations: Array<{ organisation: { id: string; name: string } }> };
type MfaChallenge = { mfaRequired: true; mfaToken: string };

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [resendState, setResendState] = useState("");
  const [resending, setResending] = useState(false);
  const [mfaToken, setMfaToken] = useState("");
  const [code, setCode] = useState("");
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (query.get("created") === "1") setNotice(query.get("verified") === "1" ? "Account created. Email verification is bypassed for local development. Sign in to set up your workspace." : "Account created. Check your inbox to verify your email, then sign in to set up your workspace.");
  }, []);

  function finish(result: LoginResponse) {
    localStorage.setItem("zyva_user_name", result.user.fullName);
    const organisationId = result.organisations[0]?.organisation.id;
    // No organisation yet (new account, or every membership ended): set one up, or resume setup.
    if (!organisationId) { localStorage.removeItem("zyva_organisation"); router.push("/onboarding"); return; }
    const saved = localStorage.getItem("zyva_organisation");
    if (!result.organisations.some((item) => item.organisation.id === saved)) localStorage.setItem("zyva_organisation", organisationId);
    router.push("/dashboard");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      const result = await api<LoginResponse | MfaChallenge>("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
      if ("mfaRequired" in result) { setMfaToken(result.mfaToken); setPassword(""); return; }
      finish(result);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to sign in"); }
    finally { setBusy(false); }
  }

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setBusy(true);
    try { finish(await api<LoginResponse>("/auth/mfa/verify", { method: "POST", body: JSON.stringify({ mfaToken, code: code.trim() }) })); }
    catch (e) {
      const message = e instanceof Error ? e.message : "Unable to verify";
      setError(message); setCode("");
      if (/sign in again/i.test(message)) setMfaToken("");
    }
    finally { setBusy(false); }
  }

  async function resendVerification() {
    setResending(true); setResendState("");
    try { await api("/auth/resend-verification", { method: "POST", body: JSON.stringify({ email }) }); setResendState("If this account needs verification, a new link has been sent."); }
    catch (e) { setResendState(e instanceof Error ? e.message : "Unable to send a verification link"); }
    finally { setResending(false); }
  }

  return <main className="login-screen">
    <AuthAside title={<>Every enquiry deserves a <em>thoughtful</em> follow-up.</>} text="Bring your customer relationships, team follow-ups, and conversations into one clear workspace, whatever your business." points={["Leads, customers and bookings in one place", "Consent-aware WhatsApp, SMS and email", "Each organisation's data kept strictly separate"]} />
    <section className="login-main"><div className="login-card">
      {mfaToken ? <>
        <div className="eyebrow">Two-step verification</div><h2>Enter your code</h2><p>Open your authenticator app and enter the 6-digit code for Zyva Connect. Lost your phone? Enter one of your recovery codes instead.</p>
        <form onSubmit={submitCode}>
          <div className="field"><label htmlFor="mfa-code">Code</label><input id="mfa-code" autoFocus autoComplete="one-time-code" inputMode="text" required maxLength={20} value={code} onChange={(e) => setCode(e.target.value)} placeholder="123456 or abcd-efgh" /></div>
          {error && <div className="form-message" role="alert">{error}</div>}
          <button className="button wide" disabled={busy}>{busy ? "Checking…" : <>Verify and sign in <ArrowRight size={15} /></>}</button>
          <button type="button" className="demo-fill" style={{ margin: "12px auto 0" }} onClick={() => { setMfaToken(""); setCode(""); setError(""); }}>Back to sign in</button>
        </form>
      </> : <>
      <div className="eyebrow">Welcome back</div><h2>Sign in to your workspace</h2><p>Use your Zyva Connect team account to continue.</p>
      <form onSubmit={submit}>
        {notice && <div className="form-message success" role="status">{notice}</div>}
        <div className="field"><label htmlFor="email">Work email</label><input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" /></div>
        <div className="field"><label htmlFor="password">Password</label><input id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" /></div>
        <div className="login-row">
          {process.env.NEXT_PUBLIC_DEMO_LOGIN_ENABLED === "true" ? <div className="demo-fills"><span>Demo:</span>
            <button type="button" className="chip-button" title="Fill demo admin (owner)" onClick={() => { setEmail("admin@zyvaconnect.com"); setPassword("ZyvaDemo!2026"); }}>Owner</button>
            <button type="button" className="chip-button" title="Fill demo staff" onClick={() => { setEmail("demo@zyvaconnect.com"); setPassword("ZyvaDemo!2026"); }}>Staff</button>
          </div> : <span />}
          <Link href="/forgot-password" className="text-link">Forgot password?</Link>
        </div>
        {error && <div className="form-message" role="alert">{error} {error.toLowerCase().includes("verify") && <button type="button" onClick={() => void resendVerification()} disabled={resending} style={{ marginLeft: 6, border: 0, background: "transparent", color: "var(--brand-blue)", fontWeight: 700, cursor: "pointer" }}>{resending ? "Sending…" : "Resend link"}</button>}</div>}
        {resendState && <div className="form-message success" role="status">{resendState}</div>}
        <button className="button wide" disabled={busy}>{busy ? "Signing in…" : <>Sign in <ArrowRight size={15} /></>}</button>
      </form>
      </>}
      <div className="login-foot">New to Zyva Connect? <Link href="/register" style={{ color: "var(--brand-blue)", fontWeight: 700, textDecoration: "none" }}>Create an organisation</Link>{process.env.NODE_ENV === "development" && process.env.NEXT_PUBLIC_DEMO_LOGIN_ENABLED === "true" && <><br /><br /><Link href="/platform-login" style={{ color: "var(--brand-blue)", fontWeight: 700, textDecoration: "none" }}>Superadmin demo sign in</Link></>}<br /><br />By continuing, you agree to use this workspace for customer relationship management. Do not enter medical records or other sensitive personal data.</div>
    </div></section>
  </main>;
}
