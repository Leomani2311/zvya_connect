"use client";

import { useEffect, useState } from "react";
import { InvoiceDocument } from "@/components/invoice-document";

/** An organisation's invoice, for platform admins: /platform/organisations/invoice?org=…&id=… */
export default function AdminInvoicePage() {
  const [params, setParams] = useState<{ org: string; id: string } | null>(null);
  useEffect(() => { const q = new URLSearchParams(window.location.search); setParams({ org: q.get("org") ?? "", id: q.get("id") ?? "" }); }, []);
  return <InvoiceDocument path={params?.org && params.id ? `/platform/tenants/${encodeURIComponent(params.org)}/invoices/${encodeURIComponent(params.id)}` : null}
    back={{ href: params?.org ? `/platform/organisations/view?id=${encodeURIComponent(params.org)}` : "/platform/organisations", label: "Organisation" }} />;
}
