"use client";

import { useEffect, useState } from "react";
import { Check, CreditCard, Mail } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Interval = "MONTHLY" | "ANNUAL";
type Quote = { interval: Interval; amountPaise: number; taxInclusive: boolean; netPaise: number; gstPaise: number; totalPaise: number; gstRateBasisPoints: number };
type Entry = { itemId: string; kind: "PLAN" | "MODULE" | "BUNDLE" | "ADDON"; code: string; name: string; description: string; recommended: boolean; badge: string; highlights: string[]; quotes: Quote[]; annualSavingsPaise: number | null };
type Billing = {
  state: "none" | "in_force" | "lapsed";
  subscription: null | { status: string; source: string; interval: Interval | null; currentPeriodStart: string; currentPeriodEnd: string | null; trialEndsAt: string | null; cancelAtPeriodEnd: boolean; endedAt: string | null; items: Array<{ kind: string; name: string; quantity: number }> };
  usage: Record<"users" | "customers", { used: number; max: number | null; enforced: boolean }>;
  storefront: null | { headline: string; description: string; termsNote: string; intervals: "MONTHLY" | "ANNUAL" | "BOTH"; annualSavingsLabel: string; checkout: "SELF_SERVE" | "CONTACT_SALES"; contactEmail: string; paymentsAvailable: boolean; items: Entry[] };
};

/** One money format on this page: rupees with paise, Indian digit grouping. */
const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" }) : "";
const per = (interval: Interval) => interval === "MONTHLY" ? "month" : "year";
const SOURCE: Record<string, string> = { TRIAL: "Free trial", COMPLIMENTARY: "Complimentary", MANUAL: "Paid" };

/** Plan & billing: the organisation's subscription, its usage, and the plans Zyva offers. */
export default function BillingPage() {
  const orgId = useOrganisationId();
  const [data, setData] = useState<Billing | null>(null);
  const [error, setError] = useState("");
  const [interval, setInterval] = useState<Interval>("MONTHLY");

  useEffect(() => {
    if (!orgId) return;
    api<Billing>(`/organisations/${orgId}/billing`).then((b) => {
      setData(b);
      const hasMonthly = b.storefront?.items.some((e) => e.quotes.some((q) => q.interval === "MONTHLY"));
      if (b.storefront && (b.storefront.intervals === "ANNUAL" || !hasMonthly)) setInterval("ANNUAL");
    }).catch((e) => setError(e instanceof Error ? e.message : "Plan & billing could not be loaded"));
  }, [orgId]);

  return <AppShell section="Plan & billing">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Plan &amp; billing</h1><p className="subhead">Your subscription, what you are using and the plans available</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{/permission/i.test(error) ? "Only people who manage billing can see this page. Ask your workspace owner." : error}</div>}
    {!data && !error && <div className="panel" role="status">Loading…</div>}
    {data && <>
      <section className="content-grid billing-top">
        <Current data={data} />
        <div className="panel">
          <div className="panel-title">Usage</div>
          <Usage label="Team members" {...data.usage.users} />
          <Usage label="Customers" {...data.usage.customers} />
        </div>
      </section>
      {data.storefront ? <Offer store={data.storefront} interval={interval} setInterval={setInterval} />
        : <section className="panel" style={{ marginTop: 16 }}><p className="panel-description">To change your plan, contact Zyva support</p></section>}
    </>}
  </AppShell>;
}

function Current({ data }: { data: Billing }) {
  const s = data.subscription;
  if (!s || data.state === "none") return <div className="panel"><div className="panel-title">Your plan</div><p className="panel-description">You don&apos;t have a subscription. Your workspace uses the limits Zyva set for it.</p></div>;
  const plan = s.items.find((i) => i.kind === "PLAN");
  const extras = s.items.filter((i) => i.kind !== "PLAN");
  const ended = data.state === "lapsed";
  return <div className="panel">
    <div className="panel-heading"><div className="panel-title">Your plan</div>
      <span className={`badge ${ended ? "red" : s.status === "TRIALING" ? "amber" : "green"}`}>{ended ? "Ended" : s.status === "TRIALING" ? "Trial" : s.status === "PAST_DUE" ? "Payment due" : "Active"}</span></div>
    <div className="billing-plan-name">{plan?.name ?? "—"}</div>
    <p className="panel-description">
      {ended ? <>Ended{s.endedAt ? ` on ${day(s.endedAt)}` : s.currentPeriodEnd ? ` on ${day(s.currentPeriodEnd)}` : ""}. Core features still work and all your data is kept. Choose a plan below to get everything back.</>
        : s.status === "TRIALING" ? <>Free trial until {day(s.trialEndsAt)}. No card needed.</>
        : s.currentPeriodEnd ? <>{SOURCE[s.source] ?? ""} · {s.cancelAtPeriodEnd ? "ends" : s.source === "MANUAL" ? "renews" : "until"} {day(s.currentPeriodEnd)}.</>
        : <>{SOURCE[s.source] ?? ""}, with no end date.</>}
    </p>
    {extras.length > 0 && !ended && <ul className="billing-list">{extras.map((e) => <li key={e.name}><Check size={16} strokeWidth={1.5} /> {e.name}{e.quantity > 1 ? ` × ${e.quantity}` : ""}</li>)}</ul>}
  </div>;
}

function Usage({ label, used, max, enforced }: { label: string; used: number; max: number | null; enforced: boolean }) {
  const limited = enforced && max !== null;
  const share = limited ? Math.min(100, Math.round((used / Math.max(1, max)) * 100)) : 0;
  return <div className="limit-row">
    <div className="limit-label"><span>{label}</span><span>{limited ? `${used.toLocaleString()} of ${max!.toLocaleString()}` : `${used.toLocaleString()} · no limit`}</span></div>
    {limited && <div className="limit-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max!} aria-valuenow={used}><span className={share >= 90 ? "high" : ""} style={{ width: `${share}%` }} /></div>}
  </div>;
}

function Offer({ store, interval, setInterval }: { store: NonNullable<Billing["storefront"]>; interval: Interval; setInterval: (i: Interval) => void }) {
  const plans = store.items.filter((i) => i.kind === "PLAN");
  const extras = store.items.filter((i) => i.kind !== "PLAN");
  // Only the period chosen: never another period's price under this heading.
  const quoteFor = (e: Entry) => e.quotes.find((q) => q.interval === interval);
  const periods = new Set(store.items.flatMap((e) => e.quotes.map((q) => q.interval)));
  return <section style={{ marginTop: 16 }}>
    <div className="billing-offer-head">
      <div><h2>{store.headline}</h2>{store.description && <p className="panel-description">{store.description}</p>}</div>
      {store.intervals === "BOTH" && periods.size > 1 && <div className="segmented" role="radiogroup" aria-label="Billing period">
        {(["MONTHLY", "ANNUAL"] as const).map((i) => <button key={i} role="radio" aria-checked={interval === i} className={interval === i ? "on" : ""} onClick={() => setInterval(i)}>
          {i === "MONTHLY" ? "Monthly" : "Yearly"}{i === "ANNUAL" && store.annualSavingsLabel ? <span className="segmented-note">{store.annualSavingsLabel}</span> : null}</button>)}
      </div>}
    </div>
    <div className="billing-grid">{plans.map((e) => <Card key={e.itemId} entry={e} quote={quoteFor(e)} interval={interval} store={store} />)}</div>
    {extras.length > 0 && <>
      <h3 className="billing-subhead">Add to your plan</h3>
      <div className="billing-grid small">{extras.map((e) => <Card key={e.itemId} entry={e} quote={quoteFor(e)} interval={interval} store={store} compact />)}</div>
    </>}
    {store.termsNote && <p className="panel-description" style={{ marginTop: 14 }}>{store.termsNote}</p>}
  </section>;
}

function Card({ entry, quote, interval, store, compact = false }: { entry: Entry; quote: Quote | undefined; interval: Interval; store: NonNullable<Billing["storefront"]>; compact?: boolean }) {
  const mail = `mailto:${store.contactEmail}?subject=${encodeURIComponent(`Plan change: ${entry.name}`)}`;
  const label = entry.badge || (entry.recommended ? "Recommended" : "");
  return <div className={`panel billing-card ${entry.recommended ? "recommended" : ""} ${compact ? "compact" : ""}`}>
    <div className="billing-card-top">
      <strong>{entry.name}</strong>
      {label && <span className="billing-card-label">{label}</span>}
    </div>
    {entry.description && <p className="panel-description">{entry.description}</p>}
    {quote ? <div className="billing-price">
      <div><span className="billing-amount">{inr(quote.totalPaise)}</span><span className="billing-per"> a {per(quote.interval)}</span></div>
      {/* The receipt line: what the total is made of */}
      <dl className="billing-receipt">
        <div><dt>{quote.taxInclusive ? "Price before GST" : "Price"}</dt><dd>{inr(quote.netPaise)}</dd></div>
        <div><dt>GST {quote.gstRateBasisPoints / 100}%</dt><dd>{inr(quote.gstPaise)}</dd></div>
      </dl>
      {quote.interval === "ANNUAL" && entry.annualSavingsPaise ? <div className="billing-saving">{inr(entry.annualSavingsPaise)} less than 12 monthly payments</div> : null}
    </div> : <p className="panel-description">Not offered {interval === "MONTHLY" ? "monthly" : "yearly"}</p>}
    {entry.highlights.length > 0 && <ul className="billing-list">{entry.highlights.map((h) => <li key={h}><Check size={16} strokeWidth={1.5} /> {h}</li>)}</ul>}
    <div className="billing-action">
      {store.checkout === "CONTACT_SALES"
        ? <a className="button secondary" href={mail}><Mail size={16} strokeWidth={1.5} /> Contact us</a>
        : store.paymentsAvailable
          ? <button className="button"><CreditCard size={16} strokeWidth={1.5} /> Choose</button>
          : <><button className="button secondary" disabled aria-describedby={`soon-${entry.itemId}`}>Pay online soon</button><div id={`soon-${entry.itemId}`} className="billing-hint">Contact Zyva support to change your plan meanwhile</div></>}
    </div>
  </div>;
}
