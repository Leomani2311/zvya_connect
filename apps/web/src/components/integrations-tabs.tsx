"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useOrganisationId } from "@/lib/use-organisation";
import { moduleOn, useWorkspace } from "@/lib/workspace";

/** Tabs across the Integrations pages; each follows the module it belongs to (the server enforces it too). */
const TABS = [
  { href: "/settings/integrations", label: "Overview", module: "integrations" },
  { href: "/settings/integrations/messaging", label: "Messaging channels", module: "communication" },
  { href: "/settings/integrations/maps", label: "Google Maps", module: null },
  { href: "/settings/integrations/ai", label: "AI", module: null },
] as const;

export function IntegrationsTabs() {
  const pathname = usePathname().replace(/\/$/, "") || "/";
  const workspace = useWorkspace(useOrganisationId());
  return <nav className="tab-bar" aria-label="Integrations">
    {TABS.filter((t) => !t.module || moduleOn(workspace, t.module)).map((t) =>
      <Link key={t.href} href={t.href} className={`tab ${pathname === t.href ? "active" : ""}`} aria-current={pathname === t.href ? "page" : undefined}>{t.label}</Link>)}
  </nav>;
}
