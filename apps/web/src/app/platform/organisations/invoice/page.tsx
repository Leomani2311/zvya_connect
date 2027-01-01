"use client";

import { useEffect, useState } from "react";
import { InvoiceDocument } from "@/components/invoice-document";

/** An organisation's invoice (?org=…&id=…) or credit note (?org=…&credit=…), for platform admins. */
export default function AdminInvoicePage() {
  const [params, setParams] = useState<{ org: string; id: string; kind: "invoices" | "credit-notes" } | null>(null);
  useEffect(() => { const q = new URLSearchParams(window.location.search); const credit = q.get("credit"); setParams({ org: q.get("org") ?? "", id: credit ?? q.get("id") ?? "", kind: credit ? "credit-notes" : "invoices" }); }, []);
  return <InvoiceDocument path={params?.org && params.id ? `/platform/tenants/${encodeURIComponent(params.org)}/${params.kind}/${encodeURIComponent(params.id)}` : null}
    back={{ href: params?.org ? `/platform/organisations/view?id=${encodeURIComponent(params.org)}` : "/platform/organisations", label: "Organisation" }} />;
}
