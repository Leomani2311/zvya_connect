"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { AuthAside } from "@/components/auth-aside";

type Invitation = { organisationName: string; email: string; fullName: string; needsAccount: boolean };

export default function AcceptInvitePage() {
  const [token, setToken] = useState("");
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const value = new URLSearchParams(window.location.search).get("token") ?? "";
    setToken(value);
    if (!value) { setError("This invitation link is incomplete. Open the link from your email again."); return; }
    api<Invitation>("/invitations/lookup", { method: "POST", body: JSON.stringify({ token: value }) })
      .then((found) => { setInvitation(found); setFullName(found.fullName); })
      .catch((e: Error) => setError(e.message));
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      await api("/invitations/accept", { method: "POST", body: JSON.stringify(invitation?.needsAccount ? { token, fullName, password } : { token }) });
      setDone(true);
    } catch (e) { setError(e instanceof Error ? e.message : "This invitation link is invalid or has expired"); }
    finally { setBusy(false); }
  }

  return <main className="login-screen">
    <AuthAside title={<>Join your <em>team</em>.</>} text="Accept the invitation to work with your colleagues in Zyva Connect." points={["Shared customers, leads and follow-ups", "Access set by your organisation's owner", "Secure sign-in with optional two-step verification"]} />
    <section className="login-main"><div className="login-card">
      <div className="eyebrow">Invitation</div>
      {done ? <>
        <h2>You&apos;re in</h2>
        <p>You have joined {invitation?.organisationName}. Sign in with {invitation?.email} to get started.</p>
        <Link className="button wide" href="/login">Sign in</Link>
      </> : invitation ? <>
        <h2>Join {invitation.organisationName}</h2>
        <p>{invitation.needsAccount ? "Confirm your name and choose a password for your new account." : `You already have an account as ${invitation.email}. Accept to add this organisation to it.`}</p>
        <form onSubmit={submit}>
          <div className="field"><label htmlFor="email">Email</label><input id="email" value={invitation.email} readOnly disabled /></div>
          {invitation.needsAccount && <>
            <div className="field"><label htmlFor="fullName">Full name</label><input id="fullName" autoComplete="name" required maxLength={180} value={fullName} onChange={(e) => setFullName(e.target.value)} /></div>
            <div className="field"><label htmlFor="password">Password</label><input id="password" type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={password} onChange={(e) => setPassword(e.target.value)} /><span className="form-hint" style={{ margin: 0 }}>At least 12 characters.</span></div>
          </>}
          {error && <div className="form-message" role="alert">{error}</div>}
          <button className="button wide" disabled={busy}>{busy ? "Joining…" : "Accept invitation"}</button>
        </form>
      </> : <>
        <h2>{error ? "Invitation unavailable" : "Checking your invitation…"}</h2>
        {error ? <><div className="form-message" role="alert">{error}</div><p>Ask the person who invited you to send a new invitation.</p><Link className="button secondary wide" href="/login">Go to sign in</Link></> : <span className="skeleton" style={{ height: 44, marginTop: 12 }} />}
      </>}
    </div></section>
  </main>;
}
