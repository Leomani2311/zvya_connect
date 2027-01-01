"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, ReactNode, useContext, useEffect, useState } from "react";
import { Activity, Building2, ChartNoAxesCombined, LayoutTemplate, ListChecks, LogOut, Menu, ScrollText, Settings2, ShieldCheck, Store, Tags, UsersRound, X } from "lucide-react";
import { api } from "@/lib/api";

export type PlatformAdmin = {
  user: { id: string; fullName: string; email: string };
  superAdmin: boolean;
  permissions: string[];
  /** organisationIds: the organisations a limited admin works in (null: all). */
  scope: { organisationIds: string[] | null; accessExpiresAt: string | null };
  session: { expiresAt: string; idleMinutes: number };
};

const AdminContext = createContext<PlatformAdmin | null>(null);
/** The signed-in platform admin (inside PlatformShell). */
export const usePlatformAdmin = () => useContext(AdminContext);
/** Whether the signed-in admin may use a permission ("super": super admins only). */
export function can(admin: PlatformAdmin | null, permission?: string) {
  if (!admin) return false;
  if (!permission) return true;
  if (permission === "super") return admin.superAdmin;
  return admin.superAdmin || admin.permissions.includes(permission);
}

// Sections of the admin console. The server enforces each permission; hiding is only for clarity.
// "global": platform-wide pages, hidden from admins limited to some organisations.
const SECTIONS: Array<{ label: string; href: string; icon: typeof Building2; permission?: string; global?: true }> = [
  { label: "Overview", href: "/platform", icon: ChartNoAxesCombined },
  { label: "Organisations", href: "/platform/organisations", icon: Building2, permission: "tenants.view" },
  { label: "Users", href: "/platform/users", icon: UsersRound, permission: "users.view" },
  { label: "Admin team", href: "/platform/team", icon: ShieldCheck, permission: "admins.manage" },
  { label: "Business templates", href: "/platform/templates", icon: LayoutTemplate, permission: "templates.manage" },
  { label: "Entitlements", href: "/platform/entitlements", icon: ListChecks, permission: "tenants.view" },
  { label: "Plans & pricing", href: "/platform/catalogue", icon: Tags, permission: "plans.manage", global: true },
  { label: "Subscription page", href: "/platform/storefront", icon: Store, permission: "plans.manage", global: true },
  { label: "Plans & settings", href: "/platform/settings", icon: Settings2, permission: "tenants.view", global: true },
  { label: "Audit & sign-ins", href: "/platform/audit", icon: ScrollText, permission: "audit.view" },
  { label: "System health", href: "/platform/health", icon: Activity, permission: "system.view" },
];

/**
 * Layout of the admin console: sidebar of the sections this admin may open, a top bar, and the
 * page. Sends anyone without an admin session to the admin sign-in.
 */
export function PlatformShell({ title, eyebrow, actions, permission, children }: { title: string; eyebrow?: string; actions?: ReactNode; permission?: string; children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [admin, setAdmin] = useState<PlatformAdmin | null>(null);
  const [open, setOpen] = useState(false);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    api<PlatformAdmin>("/platform/auth/me").then(setAdmin).catch((e: unknown) => {
      // Only a missing or expired session goes back to sign-in; anything else is shown here.
      const message = e instanceof Error ? e.message : "";
      if (/unauthori|sign in|session|\(401\)/i.test(message)) router.replace("/platform-login");
      else setLoadError(message || "The admin console could not be loaded");
    });
  }, [router]);
  useEffect(() => setOpen(false), [pathname]);

  async function signOut() {
    await api("/platform/auth/logout", { method: "POST" }).catch(() => undefined);
    router.replace("/platform-login");
  }

  const current = (href: string) => href === "/platform" ? pathname === "/platform" : pathname === href || pathname.startsWith(`${href}/`);
  const initials = (admin?.user.fullName ?? "A").split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase();

  return <AdminContext.Provider value={admin}>
    <div className={`app-frame platform-frame ${open ? "sidebar-open" : ""}`}>
      <div className="sidebar-backdrop" onClick={() => setOpen(false)} aria-hidden="true" />
      <aside className="sidebar" aria-label="Admin console navigation">
        <div className="brand">
          <span className="brand-mark platform-mark"><ShieldCheck size={17} /></span><span className="brand-name">zyva admin</span>
          <button className="icon-button sidebar-close" aria-label="Close menu" onClick={() => setOpen(false)}><X size={17} /></button>
        </div>
        <div className="sidebar-workspace"><span className="workspace-badge">Z</span><div className="workspace-text"><span className="workspace-label">Console</span><span className="workspace-name">Platform administration</span></div></div>
        <nav className="nav-list">{SECTIONS.filter((s) => !admin || (can(admin, s.permission) && !(s.global && admin.scope.organisationIds))).map(({ label, href, icon: Icon }) =>
          <Link key={href} href={href} title={label} aria-current={current(href) ? "page" : undefined} className={`nav-item ${current(href) ? "active" : ""}`}><Icon size={17} strokeWidth={1.9} /><span className="nav-label">{label}</span></Link>)}
        </nav>
        <div className="sidebar-user">
          <span className="avatar">{initials}</span>
          <div className="sidebar-user-text"><strong>{admin?.user.fullName ?? "…"}</strong><span>{admin ? (admin.superAdmin ? "Super admin" : "Platform admin") : ""}</span></div>
          <button className="icon-button" title="Sign out" aria-label="Sign out" onClick={() => void signOut()}><LogOut size={16} /></button>
        </div>
      </aside>
      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button className="icon-button menu-button" aria-label="Open menu" onClick={() => setOpen(true)}><Menu size={18} /></button>
            <span className="crumb-root">Admin console</span>
          </div>
          <div className="top-actions">
            {admin?.scope.organisationIds && <span className="platform-scope" title="Your access is limited to these organisations">Limited to {admin.scope.organisationIds.length} organisation{admin.scope.organisationIds.length === 1 ? "" : "s"}</span>}
            {admin?.scope.accessExpiresAt && <span className="platform-scope" title="Your admin access ends then">Access until {day(admin.scope.accessExpiresAt)}</span>}
            {admin && <span className="platform-session" title={`Signs out after ${admin.session.idleMinutes} idle minutes`}>Session until {new Date(admin.session.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>}</div>
        </header>
        <main className="page">
          <div className="page-head"><div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1></div>{actions && <div className="page-actions">{actions}</div>}</div>
          {loadError ? <div className="error-box" role="alert">{loadError}</div>
            : !admin ? <div className="panel" role="status">Loading…</div>
            : !can(admin, permission) ? <div className="panel" role="alert"><div className="panel-title">Not available to your role</div><p className="panel-description">Ask a super admin for access to this section.</p></div>
            : children}
        </main>
      </div>
    </div>
  </AdminContext.Provider>;
}

// ---------- Small shared pieces for admin pages ----------

/** Formats paise as rupees. */
export const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
export const when = (value: string | null | undefined) => value ? new Date(value).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—";
export const day = (value: string | null | undefined) => value ? new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—";

export function StatusBadge({ status }: { status: string }) {
  const tone = /^(active|published|ok|success)$/i.test(status) ? "green" : /^(suspended|locked|invited|pending|degraded)$/i.test(status) ? "amber" : /^(deleted|failed|removed)$/i.test(status) ? "red" : "";
  return <span className={`badge ${tone}`}>{status.toLowerCase().replace(/_/g, " ")}</span>;
}

/** Messages after an action, and a way to run one. */
export function useNotice() {
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function run(action: () => Promise<unknown>, done: string) {
    setError(""); setNotice("");
    try { await action(); setNotice(done); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "That could not be done"); return false; }
  }
  const banner = <>{error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}{notice && <div className="form-message success" role="status">{notice}</div>}</>;
  return { run, banner, setError };
}

export const actionLabel = (action: string) => action.replace(/^platform\./, "").replace(/[._]/g, " ");

export function Metric({ label, value, note }: { label: string; value: string; note: string }) {
  return <article className="metric-card"><div className="metric-label">{label}</div><div className="metric-value">{value}</div><div className="metric-note">{note}</div></article>;
}
