"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Building, Building2, CreditCard, ShieldCheck, UserRound, UsersRound } from "lucide-react";

/**
 * Two settings areas, kept apart as the server keeps them apart:
 * - Account settings: the signed-in person (their profile, the organisations they belong to and their
 *   access in each, their security). Opened from the avatar menu.
 * - Workspace settings: the organisation (its profile, its members, its plan and billing).
 * Each page still checks permissions on the server; tabs are navigation only.
 */
export const ACCOUNT_TABS = [
  { href: "/account", label: "Profile", icon: UserRound },
  { href: "/account/organisations", label: "Organisations", icon: Building },
  { href: "/settings/security", label: "Security", icon: ShieldCheck },
] as const;
export const WORKSPACE_TABS = [
  { href: "/settings", label: "General", icon: Building2 },
  { href: "/team", label: "Members", icon: UsersRound },
  { href: "/settings/billing", label: "Plan & billing", icon: CreditCard },
] as const;

const AREAS = { account: { title: "Account settings", tabs: ACCOUNT_TABS }, workspace: { title: "Workspace settings", tabs: WORKSPACE_TABS } } as const;

export function SettingsHeader({ area, description }: { area: keyof typeof AREAS; description: string }) {
  const pathname = usePathname().replace(/\/$/, "") || "/";
  const { title, tabs } = AREAS[area];
  return <>
    <div className="page-head"><div><h1>{title}</h1><p className="subhead">{description}</p></div></div>
    <nav className="tab-bar account-tabs" aria-label={title}>
      {tabs.map((t) => <Link key={t.href} href={t.href} className={`tab ${pathname === t.href ? "active" : ""}`} aria-current={pathname === t.href ? "page" : undefined}><t.icon size={15} aria-hidden="true" />{t.label}</Link>)}
    </nav>
  </>;
}

/** Breadcrumb for a settings page: [area title, tab label], or null for other pages. */
export function settingsCrumbs(pathname: string): [string, string] | null {
  for (const { title, tabs } of Object.values(AREAS)) {
    const tab = tabs.find((t) => t.href === pathname);
    if (tab) return [title, tab.label];
  }
  return null;
}
