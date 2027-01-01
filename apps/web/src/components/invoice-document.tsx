"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Printer } from "lucide-react";
import { api } from "@/lib/api";

type Party = { legalName: string; gstin: string | null; addressLine1: string | null; addressLine2: string | null; city: string | null; state: string | null; stateCode: string | null; postalCode: string | null; email?: string | null };
type Common = {
  id: string; number: string; issuedAt: string; seller: Party; buyer: Party; placeOfSupply: string; placeOfSupplyName: string | null;
  taxSplit: "CGST_SGST" | "IGST"; lines: Array<{ description: string; sac: string; quantity: number; taxablePaise: number }>;
  taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; totalPaise: number; gstRateBasisPoints: number;
};
export type Invoice = Common & { kind: "invoice"; payment: { orderId: string; method: "CASHFREE" | "MANUAL"; reference: string | null; paidAt: string | null } };
/** A credit note reduces an invoice (after a refund); printed in the same layout. */
export type CreditNote = Common & { kind: "credit_note"; reason: string; against: { number: string; issuedAt: string }; refund: { method: "CASHFREE" | "MANUAL"; reference: string | null; refundId: string; completedAt: string | null } };
type Doc = Invoice | CreditNote;

const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" }) : "";
const pct = (bps: number) => `${(bps / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}%`;

/** Rupees in words, Indian style ("One Thousand One Hundred Seventy-Eight Rupees and Eighty-Two Paise"). */
function words(paise: number) {
  const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const two = (n: number) => n < 20 ? ones[n]! : `${tens[Math.floor(n / 10)]}${n % 10 ? `-${ones[n % 10]}` : ""}`;
  const three = (n: number) => [n >= 100 ? `${ones[Math.floor(n / 100)]} Hundred` : "", n % 100 ? two(n % 100) : ""].filter(Boolean).join(" ");
  const say = (n: number): string => {
    if (n === 0) return "Zero";
    const parts: string[] = [];
    for (const [size, name] of [[10_000_000, "Crore"], [100_000, "Lakh"], [1_000, "Thousand"]] as const) {
      if (n >= size) { parts.push(`${say(Math.floor(n / size))} ${name}`); n %= size; }
    }
    if (n) parts.push(three(n));
    return parts.join(" ");
  };
  const rupees = Math.floor(paise / 100), rest = paise % 100;
  return `${say(rupees)} Rupees${rest ? ` and ${two(rest)} Paise` : ""} only`;
}

function Address({ party }: { party: Party }) {
  return <>
    <strong>{party.legalName}</strong>
    {party.addressLine1 && <span>{party.addressLine1}</span>}
    {party.addressLine2 && <span>{party.addressLine2}</span>}
    {party.city && <span>{party.city} {party.postalCode}</span>}
    {party.state && <span>{party.state} ({party.stateCode})</span>}
    <span>{party.gstin ? `GSTIN ${party.gstin}` : "Unregistered"}</span>
  </>;
}

/** A GST tax invoice as printed (or saved as PDF from the browser's print dialog). */
export function InvoiceDocument({ path, back }: { path: string | null; back: { href: string; label: string } }) {
  const [invoice, setInvoice] = useState<Doc | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!path) return;
    api<Doc>(path).then(setInvoice).catch((e) => setError(e instanceof Error ? e.message : "The document could not be loaded"));
  }, [path]);
  const note = invoice?.kind === "credit_note" ? invoice : null;
  const name = note ? "Credit note" : "Invoice";
  useEffect(() => { if (invoice) document.title = `${name} ${invoice.number}`; }, [invoice, name]);

  const half = invoice ? pct(invoice.gstRateBasisPoints / 2) : "";
  return <main className="invoice-page">
    <div className="invoice-tools">
      <a className="invoice-back" href={back.href}><ArrowLeft size={16} aria-hidden /> {back.label}</a>
      {invoice && <button className="button" onClick={() => window.print()}><Printer size={16} aria-hidden /> Print or save as PDF</button>}
    </div>
    {error && <div className="error-box" role="alert">{/not found/i.test(error) ? "This document doesn't exist, or it isn't yours." : error}</div>}
    {!invoice && !error && <div className="panel" role="status">Loading…</div>}
    {invoice && <article className="invoice" aria-label={`${name} ${invoice.number}`}>
      <header className="invoice-head">
        <div><div className="invoice-label">From</div><div className="invoice-party"><Address party={invoice.seller} />{invoice.seller.email && <span>{invoice.seller.email}</span>}</div></div>
        <div className="invoice-title">
          <h1>{note ? "Credit note" : "Tax invoice"}</h1>
          <dl>
            <div><dt>{name}</dt><dd className="invoice-no">{invoice.number}</dd></div>
            <div><dt>Date</dt><dd>{day(invoice.issuedAt)}</dd></div>
            {note && <div><dt>Against invoice</dt><dd><span className="invoice-no">{note.against.number}</span> of {day(note.against.issuedAt)}</dd></div>}
            <div><dt>Place of supply</dt><dd>{invoice.placeOfSupplyName} ({invoice.placeOfSupply})</dd></div>
          </dl>
        </div>
      </header>
      <section className="invoice-bill-to">
        <div className="invoice-label">Billed to</div>
        <div className="invoice-party"><Address party={invoice.buyer} /></div>
      </section>
      <div className="invoice-scroll"><table className="invoice-lines">
        <thead><tr><th>Description</th><th className="invoice-sac">SAC</th><th className="num">Qty</th><th className="num">Taxable value</th></tr></thead>
        <tbody>{invoice.lines.map((l, i) => <tr key={i}><td>{l.description}</td><td className="invoice-sac">{l.sac}</td><td className="num">{l.quantity}</td><td className="num">{inr(l.taxablePaise)}</td></tr>)}</tbody>
      </table></div>
      <dl className="invoice-totals">
        <div><dt>Taxable value</dt><dd>{inr(invoice.taxablePaise)}</dd></div>
        {invoice.taxSplit === "CGST_SGST" ? <>
          <div><dt>CGST at {half}</dt><dd>{inr(invoice.cgstPaise)}</dd></div>
          <div><dt>SGST at {half}</dt><dd>{inr(invoice.sgstPaise)}</dd></div>
        </> : <div><dt>IGST at {pct(invoice.gstRateBasisPoints)}</dt><dd>{inr(invoice.igstPaise)}</dd></div>}
        <div className="invoice-total"><dt>{note ? "Total credited" : "Total"}</dt><dd>{inr(invoice.totalPaise)}</dd></div>
      </dl>
      <p className="invoice-words">{words(invoice.totalPaise)}</p>
      <footer className="invoice-foot">
        {note ? <>
          <span>Reason: {note.reason}</span>
          <span>Refunded {day(note.refund.completedAt)}, {note.refund.method === "MANUAL" ? `by bank, reference ${note.refund.reference}` : `to the original payment method, refund ${note.refund.refundId}`}</span>
        </> : invoice.kind === "invoice" && <span>Paid {day(invoice.payment.paidAt)}, {invoice.payment.method === "MANUAL" ? `bank or cheque reference ${invoice.payment.reference}` : `online, order ${invoice.payment.orderId}`}</span>}
        <span>Tax is not payable under reverse charge. This is a computer-generated {note ? "credit note" : "invoice"} and needs no signature.</span>
      </footer>
    </article>}
  </main>;
}
