"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { Bell, Blocks, BookOpen, Building2, Plus, CalendarClock, ChartNoAxesCombined, Kanban, ListPlus, CheckSquare, Check, ChevronDown, ChevronRight, ChevronsUpDown, ContactRound, Inbox, LayoutDashboard, LogOut, Menu, ScrollText, Search, Settings2, Share2, ShieldCheck, UsersRound, X, Zap, Megaphone, MapPinned, MessageSquare, MessageSquareHeart, Plug, Target, CreditCard, FileText, Briefcase, TrendingUp, Library, Workflow, LayoutGrid, Settings as Cog, UserRound, Building, type LucideIcon } from "lucide-react";
import { settingsCrumbs } from "@/components/account-tabs";
import { FormEvent, ReactNode, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { Logo, OrgMark, useOrgLogo } from "@/components/logo";
import { moduleOn, selectOrganisation, useWorkspace } from "@/lib/workspace";

type Me = { user: { id: string; fullName: string; email?: string }; organisations: Array<{ role: string; organisation: { id: string; name: string } }>; platformAccess?: unknown };
/** Navigation entries that belong to a module (business templates); hidden while the module is off. */
/** `alt`: where the item leads when its own module is off but the alt module is on. */
type NavItem = { label: string; href: string; icon: typeof Bell; module?: string; prefix?: boolean; alt?: { module: string; href: string } };
type Counts = { openTasks: number; overdueTasks: number; newFeedback?: { count: number; low: number } };

const nav: NavItem[] = [
  { label: "Overview", href: "/dashboard", icon: LayoutDashboard },
  { label: "Inbox", href: "/inbox", icon: Inbox, module: "communication" },
  { label: "Leads", href: "/leads", icon: Target },
  { label: "Prospecting", href: "/prospecting", icon: MapPinned },
  { label: "Customers", href: "/customers", icon: ContactRound },
  { label: "Appointments", href: "/appointments", icon: CalendarClock, module: "appointments" },
  { label: "Campaigns", href: "/campaigns", icon: Megaphone, module: "marketing" },
  { label: "Follow-ups", href: "/tasks", icon: CheckSquare },
  { label: "Insights", href: "/reports", icon: ChartNoAxesCombined, module: "reports" },
];

/** Manage, in groups: the workspace itself; how sales work; what the business knows and says; what is switched on and connected. */
const manageGroups: Array<{ title: string; icon: LucideIcon; items: NavItem[] }> = [
  { title: "Workspace", icon: Briefcase, items: [
    { label: "Settings", href: "/settings", icon: Settings2 },
    { label: "Team", href: "/team", icon: UsersRound },
    { label: "Branches", href: "/branches", icon: Building2 },
    { label: "Plan & billing", href: "/settings/billing", icon: CreditCard },
    { label: "Audit log", href: "/audit", icon: ScrollText },
  ] },
  { title: "Sales", icon: TrendingUp, items: [
    { label: "Pipelines", href: "/settings/pipelines", icon: Kanban },
    { label: "Fields & sources", href: "/settings/fields", icon: ListPlus },
    { label: "Lead capture", href: "/settings/lead-capture", icon: Share2, prefix: true },
    { label: "Customer feedback", href: "/settings/feedback", icon: MessageSquareHeart },
  ] },
  { title: "Knowledge base", icon: Library, items: [
    { label: "Company knowledge", href: "/settings/knowledge", icon: BookOpen, module: "communication" },
    { label: "Templates", href: "/settings/templates", icon: FileText, module: "communication", prefix: true },
  ] },
  { title: "Automation", icon: Workflow, items: [
    { label: "Workflows", href: "/settings/automation", icon: Zap, module: "workflows" },
  ] },
  { title: "Apps & connections", icon: LayoutGrid, items: [
    { label: "Modules", href: "/settings/modules", icon: Blocks },
    { label: "Integrations", href: "/settings/integrations", icon: Plug, module: "integrations", prefix: true, alt: { module: "communication", href: "/settings/integrations/messaging" } },
  ] },
];
const manage: NavItem[] = manageGroups.flatMap((g) => g.items);

const MANAGE_PATHS = ["/team", "/branches", "/settings", "/audit"];
const MANAGE_OPEN_KEY = "zyva:manage-open";
/** Manage groups the person closed (titles), remembered on this device. */
const MANAGE_CLOSED_KEY = "zyva:manage-closed-groups";

/** Path words that are not plain capitalised English. */
const CRUMB_WORDS: Record<string, string> = { ai: "AI", maps: "Google Maps" };

/** Breadcrumb trail from the URL, using the navigation labels. */
function crumbsFor(pathname: string, section: string) {
  const settings = settingsCrumbs(pathname);
  if (settings) return settings;
  const all = [...nav, ...manage];
  const exact = all.find((item) => item.href === pathname);
  if (exact) return MANAGE_PATHS.some((p) => pathname.startsWith(p)) ? ["Manage", exact.label] : [exact.label];
  const parent = all.filter((item) => pathname.startsWith(`${item.href}/`)).sort((a, b) => b.href.length - a.href.length)[0];
  if (!parent) return [section];
  const rest = pathname.slice(parent.href.length + 1).split("/")[0] ?? "";
  const label = /^[0-9a-f-]{36}$/i.test(rest) ? "Details" : CRUMB_WORDS[rest] ?? rest.charAt(0).toUpperCase() + rest.slice(1).replace(/-/g, " ");
  return [parent.label, label];
}

/** Closes a dropdown on outside click or Escape. */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (ref.current && !ref.current.contains(event.target as Node)) close(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onPointer); document.removeEventListener("keydown", onKey); };
  }, [open, close]);
  return ref;
}

const roleLabel = (role: string) => role === "CUSTOM" ? "Custom role" : role.charAt(0) + role.slice(1).toLowerCase().replace(/_/g, " ");

export function AppShell({ children, section = "Overview" }: { children: ReactNode; section?: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [orgId, setOrgId] = useState("");
  // Manage group is open by default; if the user closes it, that choice is remembered across pages.
  const [manageOpen, setManageOpen] = useState(true);
  useEffect(() => { if (localStorage.getItem(MANAGE_OPEN_KEY) === "false") setManageOpen(false); }, []);
  const toggleManage = () => setManageOpen((open) => { localStorage.setItem(MANAGE_OPEN_KEY, String(!open)); return !open; });
  const [closedGroups, setClosedGroups] = useState<string[]>([]);
  useEffect(() => { try { const v = JSON.parse(localStorage.getItem(MANAGE_CLOSED_KEY) ?? "[]"); if (Array.isArray(v)) setClosedGroups(v.filter((x) => typeof x === "string")); } catch { /* ignore a bad value */ } }, []);
  const toggleGroup = (title: string) => setClosedGroups((closed) => {
    const next = closed.includes(title) ? closed.filter((t) => t !== title) : [...closed, title];
    localStorage.setItem(MANAGE_CLOSED_KEY, JSON.stringify(next)); return next;
  });
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [menu, setMenu] = useState<"" | "notifications" | "profile" | "workspace">("");
  const [counts, setCounts] = useState<Counts | null>(null);
  const [unread, setUnread] = useState(0);
  const [roleName, setRoleName] = useState("");
  const [term, setTerm] = useState("");
  const closeMenu = useRef(() => setMenu("")).current;
  const notificationsRef = useDismiss(menu === "notifications", closeMenu);
  const profileRef = useDismiss(menu === "profile", closeMenu);
  const workspaceRef = useDismiss(menu === "workspace", closeMenu);

  useEffect(() => {
    const saved = localStorage.getItem("zyva_organisation") ?? "";
    setOrgId(saved);
    api<Me>("/auth/me").then((value) => {
      // A signed-in person with no organisation yet sets one up first (and resumes where they left off).
      if (!value.organisations.length && !value.platformAccess) { router.replace("/onboarding"); return; }
      setMe(value);
      const first = value.organisations[0]?.organisation.id;
      if (first && !value.organisations.some((item) => item.organisation.id === saved)) {
        setOrgId(first);
        selectOrganisation(first);
      }
    }).catch(() => router.replace("/login"));
  }, [router]);
  const membership = me?.organisations.find((item) => item.organisation.id === orgId) ?? me?.organisations[0];
  const currentOrganisation = membership?.organisation;
  const workspace = useWorkspace(currentOrganisation?.id);
  const logoUrl = useOrgLogo(currentOrganisation?.id, workspace?.logoVersion);
  const visible = (item: NavItem) => !item.module || moduleOn(workspace, item.module) || (!!item.alt && moduleOn(workspace, item.alt.module));
  /** The item itself, or its alt route when only the alt module is on. */
  const resolve = (item: NavItem): NavItem => item.module && item.alt && !moduleOn(workspace, item.module) ? { ...item, href: item.alt.href } : item;
  const canCreateOrganisation = Boolean(me && !me.platformAccess);
  const initials = (me?.user.fullName ?? "Z").split(" ").map((part) => part[0]).slice(0, 2).join("").toUpperCase();

  useEffect(() => {
    setSidebarOpen(false);
    setMenu("");
  }, [pathname]);

  // Follow-up counts for the notification bell.
  useEffect(() => {
    if (!currentOrganisation?.id) return;
    api<Counts>(`/organisations/${currentOrganisation.id}/analytics/dashboard`).then(setCounts).catch(() => setCounts(null));
    // Unread Inbox conversations, for the menu badge (403 when messaging is off: no badge).
    api<{ unread: number }>(`/organisations/${currentOrganisation.id}/inbox/counts`).then((c) => setUnread(c.unread)).catch(() => setUnread(0));
    api<{ roleName: string }>(`/organisations/${currentOrganisation.id}/access`).then((access) => setRoleName(access.roleName)).catch(() => setRoleName(""));
  }, [currentOrganisation?.id, pathname]);

  function switchOrganisation(id: string) {
    if (id === "__new") { router.push("/onboarding"); return; }
    setOrgId(id);
    selectOrganisation(id);
  }

  function runSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const q = term.trim();
    if (pathname === "/customers") window.dispatchEvent(new CustomEvent("zyva:search", { detail: q }));
    router.push(q ? `/customers?q=${encodeURIComponent(q)}` : "/customers");
  }

  async function signOut() {
    await api("/auth/logout", { method: "POST" }).catch(() => undefined);
    localStorage.removeItem("zyva_organisation"); localStorage.removeItem("zyva_user_name");
    router.replace("/login");
  }

  const crumbs = crumbsFor(pathname, section);
  const alerts = (counts?.overdueTasks ?? 0) + (counts?.newFeedback?.low ?? 0);

  return <div className={`app-frame ${sidebarOpen ? "sidebar-open" : ""}`}>
    <div className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} aria-hidden="true" />
    <aside className="sidebar" aria-label="Main navigation">
      <div className="brand">
        <Logo size={26} />
        <button className="icon-button sidebar-close" aria-label="Close menu" onClick={() => setSidebarOpen(false)}><X size={17} /></button>
      </div>

      <nav className="nav-list">{nav.filter(visible).map(({ label, href, icon: Icon }) => <Link key={href} title={label} aria-current={pathname === href ? "page" : undefined} className={`nav-item ${pathname === href ? "active" : ""}`} href={href}><Icon size={17} strokeWidth={1.9} /><span className="nav-label">{label}</span>{href === "/inbox" && unread > 0 && <span className="nav-count" aria-label={`${unread} unread`}>{unread > 99 ? "99+" : unread}</span>}</Link>)}</nav>

      <button className="manage-trigger" title="Manage" aria-expanded={manageOpen} onClick={toggleManage}><Cog size={16} aria-hidden="true" /><span className="nav-label">Manage</span><ChevronDown size={13} className={manageOpen ? "manage-chevron open" : "manage-chevron"} /></button>
      {manageOpen && <div className="manage-list">
        {manageGroups.map((group) => {
          const items = group.items.filter(visible).map(resolve);
          if (!items.length) return null;
          const isActive = (i: NavItem) => i.prefix ? pathname.startsWith(i.href) : pathname === i.href;
          // The group holding the current page stays open, so the highlighted item is never hidden.
          const here = items.some(isActive);
          const open = here || !closedGroups.includes(group.title);
          const id = `manage-${group.title.toLowerCase().replace(/[^a-z]+/g, "-")}`;
          return <div key={group.title} className="manage-group">
            <button type="button" className="manage-group-title" aria-expanded={open} aria-controls={id} disabled={here} title={here ? "Contains the page you're on" : open ? `Close ${group.title}` : `Open ${group.title}`} onClick={() => toggleGroup(group.title)}>
              <group.icon size={14} className="manage-group-icon" aria-hidden="true" /><span className="nav-label">{group.title}</span><ChevronRight size={12} className={`manage-group-chevron ${open ? "open" : ""}`} aria-hidden="true" />
            </button>
            {open && <div className="nav-list" id={id} role="group" aria-label={group.title}>{items.map((item) => {
              const { label, href, icon: Icon } = item; const active = isActive(item);
              return <Link key={href} title={label} aria-current={active ? "page" : undefined} className={`nav-item manage-item ${active ? "active" : ""}`} href={href}><Icon size={16} strokeWidth={1.9} /><span className="nav-label">{label}</span></Link>;
            })}</div>}
          </div>;
        })}
      </div>}

      <div className="sidebar-user">
        <span className="avatar">{initials}</span>
        <div className="sidebar-user-text"><strong>{me?.user.fullName ?? "…"}</strong><span>{roleName || (membership?.role ? membership.role.toLowerCase().replace(/_/g, " ") : "")}</span></div>
        <button className="icon-button" title="Sign out" aria-label="Sign out" onClick={() => void signOut()}><LogOut size={16} /></button>
      </div>
    </aside>

    <div className="main-area">
      <header className="topbar">
        <div className="topbar-left">
          <button className="icon-button menu-button" aria-label="Open menu" onClick={() => setSidebarOpen(true)}><Menu size={18} /></button>
          <div className="dropdown-anchor" ref={workspaceRef}>
            <button className="workspace-switch" aria-label={`Workspace: ${currentOrganisation?.name ?? "…"}. Switch workspace`} aria-haspopup="menu" aria-expanded={menu === "workspace"} onClick={() => setMenu(menu === "workspace" ? "" : "workspace")}>
              <OrgMark name={currentOrganisation?.name ?? ""} size={24} src={logoUrl} />
              <span className="workspace-switch-name">{currentOrganisation?.name ?? "Your organisation"}</span>
              <ChevronsUpDown size={14} className="workspace-switch-icon" />
            </button>
            {menu === "workspace" && <div className="dropdown dropdown-left workspace-menu" role="menu">
              <div className="dropdown-head">Workspaces</div>
              {me?.organisations.map((item) => <button key={item.organisation.id} role="menuitemradio" aria-checked={item.organisation.id === currentOrganisation?.id} className="dropdown-item" onClick={() => { setMenu(""); if (item.organisation.id !== currentOrganisation?.id) switchOrganisation(item.organisation.id); }}>
                <OrgMark name={item.organisation.name} size={22} src={item.organisation.id === currentOrganisation?.id ? logoUrl : undefined} />
                <span className="workspace-menu-text"><strong>{item.organisation.name}</strong><small>{roleLabel(item.role)}</small></span>
                {item.organisation.id === currentOrganisation?.id && <Check size={15} className="workspace-menu-check" />}
              </button>)}
              {canCreateOrganisation && <><div className="dropdown-divider" /><button role="menuitem" className="dropdown-item" onClick={() => { setMenu(""); switchOrganisation("__new"); }}><Plus size={15} /><span>New organisation</span></button></>}
            </div>}
          </div>
          <nav className="breadcrumb" aria-label="Breadcrumb">
            {crumbs.map((crumb, i) => <span key={`${crumb}-${i}`} className="crumb-part"><ChevronRight size={13} />{i === crumbs.length - 1 ? <span aria-current="page">{crumb}</span> : crumb}</span>)}
          </nav>
        </div>
        <div className="top-actions">
          <form className="global-search" role="search" onSubmit={runSearch}>
            <Search size={15} />
            <input aria-label="Search customers" placeholder="Search customers…" value={term} onChange={(e) => setTerm(e.target.value)} />
            <kbd>↵</kbd>
          </form>
          <div className="dropdown-anchor" ref={notificationsRef}>
            <button className="icon-button" aria-label={alerts ? `Notifications: ${alerts} overdue follow-ups` : "Notifications"} aria-expanded={menu === "notifications"} onClick={() => setMenu(menu === "notifications" ? "" : "notifications")}>
              <Bell size={17} />{alerts > 0 && <span className="notif-dot">{alerts > 9 ? "9+" : alerts}</span>}
            </button>
            {menu === "notifications" && <div className="dropdown" role="menu">
              <div className="dropdown-head">Notifications</div>
              {counts === null ? <div className="dropdown-empty">Loading…</div>
                : counts.overdueTasks || counts.openTasks || counts.newFeedback?.count ? <>
                  {(counts.newFeedback?.count ?? 0) > 0 && <Link role="menuitem" className="dropdown-item" href="/settings/feedback"><span className={`dot ${counts.newFeedback!.low ? "amber" : "blue"}`} /><span><strong>{counts.newFeedback!.count} new feedback answer{counts.newFeedback!.count === 1 ? "" : "s"}</strong><small>{counts.newFeedback!.low ? `${counts.newFeedback!.low} low rating${counts.newFeedback!.low === 1 ? "" : "s"} this week` : "This week"}</small></span></Link>}
                  {counts.overdueTasks > 0 && <Link role="menuitem" className="dropdown-item" href="/tasks"><span className="dot amber" /><span><strong>{counts.overdueTasks} overdue follow-up{counts.overdueTasks === 1 ? "" : "s"}</strong><small>Past their due time</small></span></Link>}
                  <Link role="menuitem" className="dropdown-item" href="/tasks"><span className="dot blue" /><span><strong>{counts.openTasks} open follow-up{counts.openTasks === 1 ? "" : "s"}</strong><small>Waiting for your team</small></span></Link>
                </>
                : <div className="dropdown-empty">You're all caught up.</div>}
            </div>}
          </div>
          <div className="dropdown-anchor" ref={profileRef}>
            <button className="profile-button" aria-label="Account menu" aria-expanded={menu === "profile"} onClick={() => setMenu(menu === "profile" ? "" : "profile")}>
              <span className="avatar" title={me?.user.fullName}>{initials}</span><ChevronDown size={14} className="profile-chevron" />
            </button>
            {menu === "profile" && <div className="dropdown" role="menu">
              <div className="dropdown-profile"><strong>{me?.user.fullName}</strong>{me?.user.email && <small>{me.user.email}</small>}</div>
              <div className="dropdown-label">Account settings</div>
              <Link role="menuitem" className="dropdown-item" href="/account"><UserRound size={15} /><span>Profile</span></Link>
              <Link role="menuitem" className="dropdown-item" href="/account/organisations"><Building size={15} /><span>My organisations</span></Link>
              <Link role="menuitem" className="dropdown-item" href="/settings/security"><ShieldCheck size={15} /><span>Security</span></Link>
              <div className="dropdown-divider" />
              <div className="dropdown-label">Workspace settings</div>
              <Link role="menuitem" className="dropdown-item" href="/settings"><Building2 size={15} /><span>General</span></Link>
              <Link role="menuitem" className="dropdown-item" href="/team"><UsersRound size={15} /><span>Members</span></Link>
              <Link role="menuitem" className="dropdown-item" href="/settings/billing"><CreditCard size={15} /><span>Plan &amp; billing</span></Link>
              {canCreateOrganisation && <><div className="dropdown-divider" /><Link role="menuitem" className="dropdown-item" href="/onboarding"><Plus size={15} /><span>New organisation</span></Link></>}
              <div className="dropdown-divider" />
              <button role="menuitem" className="dropdown-item danger" onClick={() => void signOut()}><LogOut size={15} /><span>Sign out</span></button>
            </div>}
          </div>
        </div>
      </header>
      <main className="page">{children}</main>
    </div>
  </div>;
}
