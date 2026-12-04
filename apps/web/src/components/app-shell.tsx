"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Building2, CalendarClock, ChartNoAxesCombined, Kanban, ListPlus, CheckSquare, ChevronDown, ContactRound, HeartPulse, LayoutDashboard, LogOut, ScrollText, Settings2, Share2, ShieldCheck, UsersRound, Zap, Megaphone, MessageSquare, Plug } from "lucide-react";
import { ReactNode, useEffect, useState } from "react";
import { api } from "@/lib/api";

type Me = { user: { id: string; fullName: string }; organisations: Array<{ role: string; organisation: { id: string; name: string } }> };

const nav = [
  { label: "Overview", href: "/dashboard", icon: LayoutDashboard },
  { label: "Leads", href: "/leads", icon: ChartNoAxesCombined },
  { label: "Customers", href: "/customers", icon: ContactRound },
  { label: "Appointments", href: "/appointments", icon: CalendarClock },
  { label: "Campaigns", href: "/campaigns", icon: Megaphone },
  { label: "Follow-ups", href: "/tasks", icon: CheckSquare },
];

const MANAGE_PATHS = ["/team", "/branches", "/reports", "/settings", "/audit"];

export function AppShell({ children, section = "Overview" }: { children: ReactNode; section?: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [orgId, setOrgId] = useState("");
  const [manageOpen, setManageOpen] = useState(MANAGE_PATHS.some((path) => pathname.startsWith(path)));
  useEffect(() => {
    const saved = localStorage.getItem("zyva_organisation") ?? "";
    setOrgId(saved);
    api<Me>("/auth/me").then((value) => {
      setMe(value);
      if (!saved && value.organisations[0]) {
        setOrgId(value.organisations[0].organisation.id);
        localStorage.setItem("zyva_organisation", value.organisations[0].organisation.id);
        window.dispatchEvent(new CustomEvent("zyva:organisation", { detail: value.organisations[0].organisation.id }));
      }
    }).catch(() => router.replace("/login"));
  }, [router]);
  const currentOrganisation = me?.organisations.find((item) => item.organisation.id === orgId)?.organisation ?? me?.organisations[0]?.organisation;
  const initials = (me?.user.fullName ?? "Z").split(" ").map((part) => part[0]).slice(0, 2).join("").toUpperCase();
  useEffect(() => {
    if (MANAGE_PATHS.some((path) => pathname.startsWith(path))) setManageOpen(true);
  }, [pathname]);

  async function signOut() {
    await api("/auth/logout", { method: "POST" }).catch(() => undefined);
    localStorage.removeItem("zyva_organisation"); localStorage.removeItem("zyva_user_name");
    router.replace("/login");
  }

  return <div className="app-frame">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark"><HeartPulse size={17} /></span><span className="brand-name">zyva connect</span></div>
      <div className="workspace-label">Workspace</div>
      <div className="nav-list">{nav.map(({ label, href, icon: Icon }) => <Link key={href} className={`nav-item ${pathname === href ? "active" : ""}`} href={href}><Icon size={16} strokeWidth={1.8} /><span className="nav-label">{label}</span></Link>)}</div>
      <button className="manage-trigger" title="Manage" aria-label="Manage" aria-expanded={manageOpen} onClick={() => setManageOpen((open) => !open)}><Settings2 size={15} /><span className="nav-label">Manage</span><ChevronDown size={13} className={manageOpen ? "manage-chevron open" : "manage-chevron"} /></button>
      {manageOpen && <div className="nav-list manage-list">
        <ManageLink href="/team" active={pathname === "/team"} icon={<UsersRound size={16} />}>Team</ManageLink>
        <ManageLink href="/branches" active={pathname === "/branches"} icon={<Building2 size={16} />}>Branches</ManageLink>
        <ManageLink href="/settings/pipelines" active={pathname === "/settings/pipelines"} icon={<Kanban size={16} />}>Pipelines</ManageLink>
        <ManageLink href="/settings/fields" active={pathname === "/settings/fields"} icon={<ListPlus size={16} />}>Fields & sources</ManageLink>
        <ManageLink href="/settings/automation" active={pathname === "/settings/automation"} icon={<Zap size={16} />}>Automation</ManageLink>
        <ManageLink href="/settings/messaging" active={pathname === "/settings/messaging"} icon={<MessageSquare size={16} />}>Messaging</ManageLink>
        <ManageLink href="/settings/integrations" active={pathname === "/settings/integrations"} icon={<Plug size={16} />}>Integrations</ManageLink>
        <ManageLink href="/settings/lead-capture" active={pathname.startsWith("/settings/lead-capture")} icon={<Share2 size={16} />}>Lead capture</ManageLink>
        <ManageLink href="/reports" active={pathname === "/reports"} icon={<ChartNoAxesCombined size={16} />}>Reports</ManageLink>
        <ManageLink href="/audit" active={pathname === "/audit"} icon={<ScrollText size={16} />}>Audit log</ManageLink>
        <ManageLink href="/settings/security" active={pathname === "/settings/security"} icon={<ShieldCheck size={16} />}>Security</ManageLink>
        <ManageLink href="/settings" active={pathname === "/settings"} icon={<Settings2 size={16} />}>Settings</ManageLink>
      </div>}
      <div className="sidebar-bottom"><button className="nav-item" style={{ width: "100%", border: 0, background: "transparent", cursor: "pointer" }} onClick={signOut}><LogOut size={16} /><span className="nav-label">Sign out</span></button></div>
    </aside>
    <div className="main-area">
      <header className="topbar"><div className="crumb">{me && me.organisations.length > 1 ? <select className="workspace-select" aria-label="Active organisation" value={currentOrganisation?.id ?? ""} onChange={(event) => { setOrgId(event.target.value); localStorage.setItem("zyva_organisation", event.target.value); window.dispatchEvent(new CustomEvent("zyva:organisation", { detail: event.target.value })); }}>
          {me.organisations.map((membership) => <option key={membership.organisation.id} value={membership.organisation.id}>{membership.organisation.name}</option>)}
        </select> : <>{currentOrganisation?.name ?? "Your organisation"} <ChevronDown size={13} style={{ verticalAlign: "middle", marginLeft: 4 }} /></>}</div><div className="top-actions"><span className="avatar" title={me?.user.fullName}>{initials}</span></div></header>
      <main className="page">{children}</main>
    </div>
  </div>;
}

function ManageLink({ href, active, icon, children }: { href: string; active: boolean; icon: ReactNode; children: ReactNode }) {
  return <Link title={String(children)} aria-current={active ? "page" : undefined} className={`nav-item manage-item ${active ? "active" : ""}`} href={href}>{icon}<span className="nav-label">{children}</span></Link>;
}
