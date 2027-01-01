"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Building2, CreditCard, ShieldCheck, UsersRound } from "lucide-react";

/**
 * Account settings: one header and tab bar over the existing pages (nothing is duplicated). Each page
 * still checks permissions on the server; a tab someone can't use shows that page's own denied state.
 */
export const ACCOUNT_TABS = [
  { href: "/settings", label: "Workspace", icon: Building2 },
  { href: "/team", label: "Members", icon: UsersRound },
  { href: "/settings/billing", label: "Plan & billing", icon: CreditCard },
  { href: "/settings/security", label: "Security", icon: ShieldCheck },
] as const;

export function AccountTabs({ description }: { description: string }) {
  const pathname = usePathname().replace(/\/$/, "") || "/";
  return <>
    <div className="page-head"><div><h1>Account settings</h1><p className="subhead">{description}</p></div></div>
    <nav className="tab-bar account-tabs" aria-label="Account settings">
      {ACCOUNT_TABS.map((t) => <Link key={t.href} href={t.href} className={`tab ${pathname === t.href ? "active" : ""}`} aria-current={pathname === t.href ? "page" : undefined}><t.icon size={15} aria-hidden="true" />{t.label}</Link>)}
    </nav>
  </>;
}
