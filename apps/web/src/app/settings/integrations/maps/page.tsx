"use client";

import { AppShell } from "@/components/app-shell";
import { IntegrationsTabs } from "@/components/integrations-tabs";
import { MapsConnection } from "@/components/maps-connection";
import { useOrganisationId } from "@/lib/use-organisation";

export default function MapsIntegrationPage() {
  const orgId = useOrganisationId();
  return <AppShell section="Google Maps">
    <div className="page-head"><div><h1>Integrations</h1><p>Connect Zyva Connect to the tools you already use. Only owners and admins can change these.</p></div></div>
    <IntegrationsTabs />
    {orgId && <MapsConnection orgId={orgId} />}
  </AppShell>;
}
