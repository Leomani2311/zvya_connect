"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { PlatformShell, StatusBadge, can, day, usePlatformAdmin, useNotice, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

type User = {
  id: string; email: string; fullName: string; createdAt: string; emailVerifiedAt: string | null; disabledAt: string | null; deletedAt: string | null; authLockedUntil: string | null; failedAuthCount: number; mfaEnabled: boolean;
  platformAdmin: { id: string; superAdmin: boolean; status: string; role: { name: string } | null } | null;
  memberships: Array<{ id: string; role: string; status: string; createdAt: string; organisation: { id: string; name: string; status: string } }>;
  sessions: Array<{ id: string; createdAt: string; lastSeenAt: string | null; expiresAt: string; userAgent: string | null; ipAddress: string | null; platform: boolean; accessGrantId: string | null }>;
  logins: Array<{ id: string; createdAt: string; success: boolean; reason: string | null; platform: boolean; ipAddress: string | null }>;
};

const ACTIONS: Record<string, { label: string; confirm?: string; done: string; danger?: boolean }> = {
  "password-reset": { label: "Send password reset", done: "Password reset sent." },
  logout: { label: "Sign out everywhere", done: "Signed out of every session." },
  unlock: { label: "Unlock", done: "Account unlocked." },
  suspend: { label: "Suspend", confirm: "Suspend this account? They are signed out and can't sign in until reactivated.", done: "Account suspended.", danger: true },
  reactivate: { label: "Reactivate", done: "Account reactivated." },
  delete: { label: "Delete", confirm: "Delete this account? They lose access to every organisation. It can be restored later.", done: "Account deleted.", danger: true },
  restore: { label: "Restore", done: "Account restored." },
};

export default function UserPage() {
  return <PlatformShell title="User" eyebrow="Accounts" permission="users.view" actions={<Link className="button secondary" href="/platform/users"><ArrowLeft size={14} /> All users</Link>}><UserDetail /></PlatformShell>;
}

function UserDetail() {
  const admin = usePlatformAdmin();
  const [id, setId] = useState("");
  const [user, setUser] = useState<User | null>(null);
  const [resetUrl, setResetUrl] = useState("");
  const [loadError, setLoadError] = useState("");
  const { run, banner } = useNotice();
  useEffect(() => setId(new URLSearchParams(window.location.search).get("id") ?? ""), []);
  const load = useCallback(async () => { if (id) try { setUser(await api<User>(`/platform/users/${encodeURIComponent(id)}`)); } catch (e) { setLoadError(e instanceof Error ? e.message : "Could not load this user"); } }, [id]);
  useEffect(() => { void load(); }, [load]);

  if (loadError) return <div className="error-box" role="alert">{loadError}</div>;
  if (!user) return <div className="panel" role="status">Loading user…</div>;

  const locked = Boolean(user.authLockedUntil && new Date(user.authLockedUntil) > new Date());
  const available = [
    !user.deletedAt && "password-reset", !user.deletedAt && "logout", locked && "unlock",
    !user.deletedAt && (user.disabledAt ? "reactivate" : "suspend"), user.deletedAt ? "restore" : "delete",
  ].filter((a): a is string => Boolean(a));
  const self = user.id === admin?.user.id;

  async function act(action: string) {
    const meta = ACTIONS[action]!;
    if (meta.confirm && !window.confirm(meta.confirm)) return;
    await run(async () => {
      const result = await api<User | { resetUrl?: string }>(`/platform/users/${user!.id}/${action}`, { method: "POST" });
      if ("resetUrl" in result && result.resetUrl) setResetUrl(result.resetUrl);
      await load();
    }, meta.done);
  }

  return <>
    {banner}
    {resetUrl && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title">Reset link</div><p className="panel-description">Email isn't set up here, so send this link yourself. It expires soon.</p><div className="copy-field"><input readOnly value={resetUrl} onFocus={(e) => e.target.select()} aria-label="Password reset link" /></div></div>}
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-heading">
        <div><div className="panel-title" style={{ fontSize: 18 }}>{user.fullName} <StatusBadge status={user.deletedAt ? "deleted" : user.disabledAt ? "suspended" : locked ? "locked" : "active"} /></div>
          <div className="panel-description">{user.email} · {user.emailVerifiedAt ? "email verified" : "email not verified"} · two-step {user.mfaEnabled ? "on" : "off"} · joined {day(user.createdAt)}{user.failedAuthCount ? ` · ${user.failedAuthCount} failed sign-ins` : ""}</div>
          {user.platformAdmin && <div style={{ marginTop: 6 }}><span className="badge blue">{user.platformAdmin.superAdmin ? "Super admin" : `Admin · ${user.platformAdmin.role?.name ?? "no role"}`}</span> <StatusBadge status={user.platformAdmin.status} /></div>}
        </div>
        {can(admin, "users.manage") && <div className="mod-actions" style={{ flexWrap: "wrap" }}>{available.filter((a) => !(self && ["suspend", "delete", "logout"].includes(a))).map((a) =>
          <button key={a} className={`button secondary ${ACTIONS[a]!.danger ? "danger-text" : ""}`} onClick={() => void act(a)}>{ACTIONS[a]!.label}</button>)}</div>}
      </div>
    </section>
    <section className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title">Organisations</div>
      {user.memberships.length ? <div className="table-wrap"><table><thead><tr><th>Organisation</th><th>Role</th><th>Membership</th><th>Since</th></tr></thead><tbody>
        {user.memberships.map((m) => <tr key={m.id}><td>{can(admin, "tenants.view") ? <Link className="text-link" href={`/platform/organisations/view?id=${m.organisation.id}`}>{m.organisation.name}</Link> : m.organisation.name} {m.organisation.status !== "ACTIVE" && <StatusBadge status={m.organisation.status} />}</td><td>{m.role.toLowerCase().replace(/_/g, " ")}</td><td><StatusBadge status={m.status} /></td><td>{day(m.createdAt)}</td></tr>)}
      </tbody></table></div> : <p className="panel-description">Not a member of any organisation yet.</p>}
    </section>
    <section className="content-grid">
      <div className="panel"><div className="panel-title">Active sessions</div>
        {user.sessions.length ? <div className="activity-list">{user.sessions.map((s) => <div className="activity-item" key={s.id}><div><div className="activity-text">{s.platform ? "Admin console" : s.accessGrantId ? "Support access" : "Workspace"} · {s.ipAddress ?? "unknown IP"}</div><div className="activity-time">Last seen {when(s.lastSeenAt ?? s.createdAt)} · ends {when(s.expiresAt)}</div><div className="activity-time">{s.userAgent?.slice(0, 80)}</div></div></div>)}</div> : <p className="panel-description">No active sessions.</p>}
      </div>
      <div className="panel"><div className="panel-title">Recent sign-ins</div>
        {user.logins.length ? <div className="activity-list">{user.logins.map((l) => <div className="activity-item" key={l.id}><div><div className="activity-text"><StatusBadge status={l.success ? "success" : "failed"} /> {l.platform ? "Admin console" : "Workspace"}{l.reason ? ` · ${l.reason}` : ""}</div><div className="activity-time">{when(l.createdAt)} · {l.ipAddress ?? "unknown IP"}</div></div></div>)}</div> : <p className="panel-description">No sign-ins recorded.</p>}
      </div>
    </section>
  </>;
}
