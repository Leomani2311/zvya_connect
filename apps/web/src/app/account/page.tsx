"use client";

import { FormEvent, useEffect, useState } from "react";
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SettingsHeader } from "@/components/account-tabs";
import { api } from "@/lib/api";

type Me = { user: { id: string; fullName: string; email: string; mfaEnabled: boolean }; platformAccess?: unknown };

/** Account settings › Profile: the signed-in person's own details. */
export default function ProfilePage() {
  const [me, setMe] = useState<Me | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => { api<Me>("/auth/me").then((m) => { setMe(m); setName(m.user.fullName); }).catch((e) => setError(e instanceof Error ? e.message : "Unable to load your profile")); }, []);

  const trimmed = name.trim();
  const changed = me !== null && trimmed !== me.user.fullName;
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!changed) return;
    setSaving(true); setError(""); setNotice("");
    try { const m = await api<Me>("/auth/me", { method: "PATCH", body: JSON.stringify({ fullName: trimmed }) }); setMe(m); setName(m.user.fullName); setNotice("Your name is saved"); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to save"); } finally { setSaving(false); }
  }
  const initials = (me?.user.fullName ?? "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("");

  return <AppShell section="Profile">
    <SettingsHeader area="account" description="Your own details. They're the same in every organisation you belong to." />
    {error && <div className="error-box" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {!me ? <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div> : <>
      <section className="panel profile-card">
        <span className="profile-avatar" aria-hidden="true">{initials || "?"}</span>
        <div><div className="profile-name">{me.user.fullName}</div><div className="muted">{me.user.email}</div></div>
      </section>
      <form className="panel" onSubmit={save} style={{ marginTop: 16 }}>
        <div className="panel-heading"><div><div className="panel-title">Your details</div><div className="panel-description">Your name is shown to your team, in the audit log and on messages you send.</div></div></div>
        <div className="form-grid">
          <div className="field"><label htmlFor="p-name">Full name</label><input id="p-name" required minLength={2} maxLength={180} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} disabled={Boolean(me.platformAccess)} /></div>
          <div className="field"><label htmlFor="p-email">Email (your username)</label><input id="p-email" value={me.user.email} readOnly disabled /><small className="form-hint">You sign in with this email. To change it, contact your workspace owner or Zyva support.</small></div>
        </div>
        <div className="form-actions" style={{ marginTop: 12 }}>
          <button className="button" disabled={!changed || trimmed.length < 2 || saving}>{saving ? "Saving…" : "Save"}</button>
          {changed && <button type="button" className="button secondary" onClick={() => setName(me.user.fullName)}>Discard</button>}
        </div>
      </form>
      <section className="panel setup-strip" style={{ marginTop: 16 }}>
        <span className="onb-option-text"><strong><ShieldCheck size={14} aria-hidden="true" /> Two-step verification is {me.user.mfaEnabled ? "on" : "off"}</strong><small>{me.user.mfaEnabled ? "A code from your phone is needed after your password." : "Turn it on so a stolen password alone can't open your account."}</small></span>
        <Link className="button secondary" href="/settings/security">{me.user.mfaEnabled ? "Security" : "Turn it on"}</Link>
      </section>
    </>}
  </AppShell>;
}
