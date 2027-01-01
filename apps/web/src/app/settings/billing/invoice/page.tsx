"use client";

import { useEffect, useState } from "react";
import { InvoiceDocument } from "@/components/invoice-document";
import { useOrganisationId } from "@/lib/use-organisation";

/** One of the organisation's invoices (?id=…) or credit notes (?credit=…). */
export default function CustomerInvoicePage() {
  const orgId = useOrganisationId();
  const [doc, setDoc] = useState<{ kind: "invoices" | "credit-notes"; id: string } | null>(null);
  useEffect(() => { const q = new URLSearchParams(window.location.search); const credit = q.get("credit"); setDoc(credit ? { kind: "credit-notes", id: credit } : { kind: "invoices", id: q.get("id") ?? "" }); }, []);
  return <InvoiceDocument path={orgId && doc?.id ? `/organisations/${orgId}/billing/${doc.kind}/${encodeURIComponent(doc.id)}` : null} back={{ href: "/settings/billing", label: "Plan & billing" }} />;
}
