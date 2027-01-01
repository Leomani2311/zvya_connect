"use client";

import { useEffect, useState } from "react";
import { InvoiceDocument } from "@/components/invoice-document";
import { useOrganisationId } from "@/lib/use-organisation";

/** One of the organisation's invoices: /settings/billing/invoice?id=… */
export default function CustomerInvoicePage() {
  const orgId = useOrganisationId();
  const [id, setId] = useState("");
  useEffect(() => setId(new URLSearchParams(window.location.search).get("id") ?? ""), []);
  return <InvoiceDocument path={orgId && id ? `/organisations/${orgId}/billing/invoices/${encodeURIComponent(id)}` : null} back={{ href: "/settings/billing", label: "Plan & billing" }} />;
}
