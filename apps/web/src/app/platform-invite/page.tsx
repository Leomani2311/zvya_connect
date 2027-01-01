"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { ArrowRight } from "lucide-react";
import { api } from "@/lib/api";
import { AuthAside } from "@/components/auth-aside";

type Offer = { email: string; accountExists: boolean; fullName: string | null; invitedBy: string | null; superAdmin: boolean; role: string | null; limitedToOrganisations: number; accessExpiresAt: string | null; expiresAt: string };

const day = (value: string) => new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });

export default function PlatformInvitePage() {
  const [token, setToken] = useState("");
  const [offer, setOffer] = useState<Offer | null>(null);
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const value = new URLSearchParams(window.location.search).get("token") ?? "";
    setToken(value);
    if (!value) { setError("This invitation link is incomplete. Open the link from your email again."); return; }
    api<Offer>(`/platform/auth/invitation?token=${encodeURIComponent(value)}`).then(setOffer).catch((e) => setError(e instanceof Error ? e.message : "This invitation link is no longer valid"));
  }, []);

  async function accept(event: FormEvent) {
    event.preventDefault(); setError("");
    if (!offer?.accountExists && password !== confirm) { setError("The passwords do not match"); return; }
    setBusy(true);
    try {
      await api("/platform/auth/invitation/accept", { method: "POST", body: JSON.stringify({ token, password, ...(offer?.accountExists ? {} : { fullName }) }) });
      setDone(true); setPassword(""); setConfirm("");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not accept the invitation"); }
    finally { setBusy(false); }
  }

  const access = offer ? [
    offer.superAdmin ? "Super admin: full access, including the admin team" : `Role: ${offer.role ?? "—"}`,
    ...(offer.limitedToOrganisations ? [`Limited to ${offer.limitedToOrganisations} organisation${offer.limitedToOrganisations === 1 ? "" : "s"}`] : []),
    ...(offer.accessExpiresAt ? [`Access ends ${day(offer.accessExpiresAt)}`] : []),
  ] : [];

  return <main className="login-screen">
    <AuthAside title={<>Join the <em>admin</em> team.</>} text="The admin console is separate from organisation workspaces. Everything you do there is recorded in the platform audit log." points={["Two-step verification is required", "Access can be limited or temporary", "This link works once"]} />
    <section className="login-main"><div className="login-card">
      {done ? <>
        <div className="eyebrow">Invitation accepted</div><h2>You're on the admin team</h2>
        <p>Sign in to the admin console with <strong>{offer?.email}</strong>. You'll set up two-step verification with an authenticator app first.</p>
        <Link className="button wide" href="/platform-login">Go to admin sign in <ArrowRight size={15} /></Link>
      </> : !offer ? <>
        <div className="eyebrow">Admin invitation</div><h2>{error ? "This link can't be used" : "Checking your invitation…"}</h2>
        {error && <><p role="alert">{error}</p><div className="login-foot"><Link href="/platform-login">Admin sign in</Link></div></>}
      </> : <>
        <div className="eyebrow">Admin invitation</div>
        <h2>{offer.invitedBy ? `${offer.invitedBy} invited you` : "You're invited"}</h2>
        <p>to the Zyva Connect admin console as <strong>{offer.email}</strong>.</p>
        <ul className="invite-access">{access.map((line) => <li key={line}>{line}</li>)}</ul>
        <form onSubmit={accept}>
          {offer.accountExists ? <>
            <p>You already have an account{offer.fullName ? `, ${offer.fullName}` : ""}. Confirm it's you with its password.</p>
            <div className="field"><label htmlFor="invite-password">Password</label><input id="invite-password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></div>
          </> : <>
            <div className="field"><label htmlFor="invite-name">Your name</label><input id="invite-name" autoComplete="name" required maxLength={180} value={fullName} onChange={(e) => setFullName(e.target.value)} /></div>
            <div className="field"><label htmlFor="invite-password">Choose a password</label><input id="invite-password" type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="At least 12 characters" /></div>
            <div className="field"><label htmlFor="invite-confirm">Confirm password</label><input id="invite-confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={128} value={confirm} onChange={(e) => setConfirm(e.target.value)} /></div>
          </>}
          {error && <div className="form-message" role="alert">{error}</div>}
          <button className="button wide" disabled={busy}>{busy ? "Accepting…" : <>Accept invitation <ArrowRight size={15} /></>}</button>
        </form>
        <div className="login-foot">This link expires {day(offer.expiresAt)}.</div>
      </>}
    </div></section>
  </main>;
}
