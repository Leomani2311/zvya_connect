"use client";

import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Check, CreditCard, FileText, Mail, RotateCw } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SettingsHeader } from "@/components/account-tabs";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Interval = "MONTHLY" | "ANNUAL";
type Quote = { interval: Interval; amountPaise: number; taxInclusive: boolean; netPaise: number; gstPaise: number; totalPaise: number; gstRateBasisPoints: number };
type Entry = { itemId: string; kind: "PLAN" | "MODULE" | "BUNDLE" | "ADDON"; code: string; name: string; description: string; recommended: boolean; badge: string; highlights: string[]; quotes: Quote[]; annualSavingsPaise: number | null };
type Billing = {
  state: "none" | "in_force" | "lapsed";
  subscription: null | { status: string; source: string; interval: Interval | null; currentPeriodStart: string; currentPeriodEnd: string | null; trialEndsAt: string | null; cancelAtPeriodEnd: boolean; endedAt: string | null; items: Array<{ itemId: string; kind: string; name: string; quantity: number }>;
    nextPeriod: null | { from: string; interval: Interval; items: Array<{ kind: string; name: string; quantity: number }> } };
  usage: Record<"users" | "customers", { used: number; max: number | null; enforced: boolean }>;
  storefront: null | { headline: string; description: string; termsNote: string; intervals: "MONTHLY" | "ANNUAL" | "BOTH"; annualSavingsLabel: string; checkout: "SELF_SERVE" | "CONTACT_SALES"; contactEmail: string; paymentsAvailable: boolean; paymentMode: "sandbox" | "production"; renewWindowDays: number; items: Entry[] };
};

/** One money format on this page: rupees with paise, Indian digit grouping. */
const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" }) : "";
const SOURCE: Record<string, string> = { TRIAL: "Free trial", COMPLIMENTARY: "Complimentary", MANUAL: "Paid", ONLINE: "Paid online" };
const per = (interval: Interval) => interval === "MONTHLY" ? "month" : "year";
/** What is being paid for: a plan and its extras, for one period. */
type Basket = { plan: Entry; interval: Interval; extras: Record<string, number>; renewal: boolean };
type OrderStatus = { orderId: string; status: "CREATED" | "FAILED" | "PAID" | "EXPIRED" | "CANCELLED"; totalPaise: number; purpose: "NEW" | "RENEWAL"; applied: boolean; needsAttention: boolean };

/** Plan & billing: the organisation's subscription, its usage, and the plans Zyva offers. */
export default function BillingPage() {
  const orgId = useOrganisationId();
  const [data, setData] = useState<Billing | null>(null);
  const [error, setError] = useState("");
  const [interval, setInterval] = useState<Interval>("MONTHLY");
  const [basket, setBasket] = useState<Basket | null>(null);

  const load = useCallback((keepInterval = false) => {
    if (!orgId) return;
    api<Billing>(`/organisations/${orgId}/billing`).then((b) => {
      setData(b);
      const hasMonthly = b.storefront?.items.some((e) => e.quotes.some((q) => q.interval === "MONTHLY"));
      if (!keepInterval && b.storefront && (b.storefront.intervals === "ANNUAL" || !hasMonthly)) setInterval("ANNUAL");
    }).catch((e) => setError(e instanceof Error ? e.message : "Plan & billing could not be loaded"));
  }, [orgId]);
  useEffect(() => load(), [load]);

  // What the current subscription would renew as, when it can be renewed online now.
  const renewal = data?.storefront?.paymentsAvailable ? renewable(data) : null;

  return <AppShell section="Plan & billing">
    <SettingsHeader area="workspace" description="Your subscription, what you are using, invoices and the plans available." />
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{/permission/i.test(error) ? "Only people who manage billing can see this page. Ask your workspace owner." : error}</div>}
    {!data && !error && <div className="panel" role="status">Loading…</div>}
    {data && <>
      {orgId && <Returned orgId={orgId} onSettled={() => load(true)} />}
      <section className="billing-top">
        <Current data={data} onRenew={renewal ? () => setBasket(renewal) : null} noStore={!data.storefront} />
        <Usage label="Team members" {...data.usage.users} />
        <Usage label="Customers" {...data.usage.customers} />
      </section>
      {data.storefront && <Offer store={data.storefront} interval={interval} setInterval={setInterval} paidPlan={paidPlan(data)} renewing={Boolean(renewal)}
          onChoose={(plan) => setBasket(basketFor(data, plan, interval))} onAdd={(extra) => setBasket(withExtra(data, extra))} />}
      {orgId && <section className="billing-bottom">
        <BillingDetails orgId={orgId} />
        <Invoices orgId={orgId} />
      </section>}
    </>}
    {basket && data?.storefront && orgId && <Checkout orgId={orgId} store={data.storefront} basket={basket} setBasket={setBasket} onClose={() => setBasket(null)} />}
  </AppShell>;
}

/** What a customer with a paid plan would keep when choosing another plan: their extras still on offer and not in it. */
function basketFor(data: Billing, plan: Entry, interval: Interval): Basket {
  const s = paidPlan(data);
  const extras: Record<string, number> = {};
  for (const i of s?.items.filter((x) => x.kind !== "PLAN") ?? []) {
    const entry = data.storefront?.items.find((e) => e.itemId === i.itemId);
    if (entry && entry.quotes.some((q) => q.interval === interval)) extras[i.itemId] = i.quantity;
  }
  return { plan, interval, extras, renewal: false };
}

/** The current paid plan and extras, plus one more extra (an upgrade). */
function withExtra(data: Billing, extra: Entry): Basket {
  const s = paidPlan(data)!;
  const plan = data.storefront!.items.find((e) => e.itemId === s.items.find((i) => i.kind === "PLAN")?.itemId)!;
  const basket = basketFor(data, plan, s.interval ?? "MONTHLY");
  return { ...basket, interval: s.interval ?? "MONTHLY", extras: { ...basket.extras, [extra.itemId]: (basket.extras[extra.itemId] ?? 0) + 1 } };
}

/** A paid subscription (paid online or invoiced by Zyva) that is still running. */
const paidPlan = (data: Billing) => data.state === "in_force" && data.subscription && ["MANUAL", "ONLINE"].includes(data.subscription.source) ? data.subscription : null;

/** The same plan and extras, for the same period, when the period ends within the renewal window or has ended. */
function renewable(data: Billing): Basket | null {
  const s = paidPlan(data);
  const store = data.storefront;
  if (!s || !store || !s.interval) return null;
  const opens = s.currentPeriodEnd ? new Date(s.currentPeriodEnd).getTime() - store.renewWindowDays * 86_400_000 : Infinity;
  if (s.status === "ACTIVE" && Date.now() < opens) return null;
  const planItem = s.items.find((i) => i.kind === "PLAN");
  const plan = store.items.find((e) => e.itemId === planItem?.itemId);
  if (!plan || !plan.quotes.some((q) => q.interval === s.interval)) return null;
  const extras: Record<string, number> = {};
  for (const i of s.items.filter((x) => x.kind !== "PLAN")) {
    if (!store.items.some((e) => e.itemId === i.itemId)) return null;
    extras[i.itemId] = i.quantity;
  }
  return { plan, interval: s.interval, extras, renewal: true };
}

function Current({ data, onRenew, noStore }: { data: Billing; onRenew: (() => void) | null; noStore: boolean }) {
  const s = data.subscription;
  const contact = noStore && <p className="billing-contact"><Mail size={14} aria-hidden="true" /> To change your plan, contact Zyva support.</p>;
  if (!s || data.state === "none") return <div className="panel billing-current"><div className="panel-title">Your plan</div><div className="billing-plan-name">No subscription</div><p className="panel-description">Your workspace uses the limits Zyva set for it.</p>{contact}</div>;
  const plan = s.items.find((i) => i.kind === "PLAN");
  const extras = s.items.filter((i) => i.kind !== "PLAN");
  const ended = data.state === "lapsed";
  return <div className="panel billing-current">
    <div className="panel-heading"><div className="panel-title">Your plan</div>
      <span className={`badge ${ended ? "red" : s.status === "TRIALING" ? "amber" : "green"}`}>{ended ? "Ended" : s.status === "TRIALING" ? "Trial" : s.status === "PAST_DUE" ? "Payment due" : "Active"}</span></div>
    <div className="billing-plan-name">{plan?.name ?? "—"}</div>
    <p className="panel-description">
      {ended ? <>Ended{s.endedAt ? ` on ${day(s.endedAt)}` : s.currentPeriodEnd ? ` on ${day(s.currentPeriodEnd)}` : ""}. Core features still work and all your data is kept. Choose a plan below to get everything back.</>
        : s.status === "TRIALING" ? <>Free trial until {day(s.trialEndsAt)}. No card needed.</>
        : s.status === "PAST_DUE" ? <>{SOURCE[s.source] ?? ""} · the period ended on {day(s.currentPeriodEnd)}. Renew within 7 days of that date to keep everything working.</>
        : s.currentPeriodEnd ? <>{SOURCE[s.source] ?? ""} · {s.cancelAtPeriodEnd ? "ends" : s.source === "ONLINE" ? "paid until" : s.source === "MANUAL" ? "renews" : "until"} {day(s.currentPeriodEnd)}.</>
        : <>{SOURCE[s.source] ?? ""}, with no end date.</>}
    </p>
    {extras.length > 0 && !ended && <ul className="billing-list">{extras.map((e) => <li key={e.name}><Check size={16} strokeWidth={1.5} /> {e.name}{e.quantity > 1 ? ` × ${e.quantity}` : ""}</li>)}</ul>}
    {s.nextPeriod && !ended && <p className="panel-description billing-next">From {day(s.nextPeriod.from)}: {s.nextPeriod.items.map((i) => `${i.name}${i.quantity > 1 ? ` × ${i.quantity}` : ""}`).join(", ")}, {s.nextPeriod.interval === "ANNUAL" ? "yearly" : "monthly"}. Already paid.</p>}
    {contact}
    {onRenew && <div className="billing-renew"><button className="button" onClick={onRenew}><RotateCw size={16} strokeWidth={1.5} /> Renew for another {s.interval === "ANNUAL" ? "year" : "month"}</button></div>}
  </div>;
}

function Usage({ label, used, max, enforced }: { label: string; used: number; max: number | null; enforced: boolean }) {
  const limited = enforced && max !== null;
  const share = limited ? Math.min(100, Math.round((used / Math.max(1, max)) * 100)) : 0;
  return <div className="metric-card billing-usage">
    <span className="metric-label">{label}</span>
    <strong className="metric-value">{used.toLocaleString("en-IN")}{limited && <span className="metric-of"> of {max!.toLocaleString("en-IN")}</span>}</strong>
    {limited ? <div className="limit-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max!} aria-valuenow={used}><span className={share >= 90 ? "high" : ""} style={{ width: `${share}%` }} /></div> : null}
    <span className="metric-note">{limited ? share >= 100 ? "Limit reached" : `${(max! - used).toLocaleString("en-IN")} left` : "No limit"}</span>
  </div>;
}

function Offer({ store, interval, setInterval, onChoose, onAdd, paidPlan, renewing }: {
  store: NonNullable<Billing["storefront"]>; interval: Interval; setInterval: (i: Interval) => void; onChoose: (plan: Entry) => void; onAdd: (extra: Entry) => void;
  paidPlan: Billing["subscription"]; renewing: boolean;
}) {
  const planOf = paidPlan?.items.find((i) => i.kind === "PLAN")?.itemId;
  // The current plan's own card, while nothing is due: nothing to pay for it yet.
  const mine = (e: Entry) => e.itemId === planOf && !renewing && interval === paidPlan?.interval;
  const canPlanChange = paidPlan && !paidPlan.nextPeriod;
  const canAdd = paidPlan && !paidPlan.nextPeriod && interval === paidPlan.interval && Boolean(planOf && store.items.some((e) => e.itemId === planOf));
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
    <div className="billing-grid">{plans.map((e) => <Card key={e.itemId} entry={e} quote={quoteFor(e)} interval={interval} store={store} onChoose={() => onChoose(e)}
      current={mine(e)} label={!paidPlan ? "Choose" : e.itemId === planOf ? "Renew" : renewing ? "Switch at renewal" : "Change to this plan"} locked={Boolean(paidPlan) && !canPlanChange} />)}</div>
    {extras.length > 0 && <>
      <h3 className="billing-subhead">Add to your plan</h3>
      <div className="billing-grid small">{extras.map((e) => <Card key={e.itemId} entry={e} quote={quoteFor(e)} interval={interval} store={store} compact extra onChoose={canAdd ? () => onAdd(e) : undefined} />)}</div>
    </>}
    {store.termsNote && <p className="panel-description" style={{ marginTop: 14 }}>{store.termsNote}</p>}
  </section>;
}

function Card({ entry, quote, interval, store, compact = false, extra = false, onChoose, current = false, locked = false, label = "Choose" }: {
  entry: Entry; quote: Quote | undefined; interval: Interval; store: NonNullable<Billing["storefront"]>; compact?: boolean; extra?: boolean;
  onChoose?: () => void; current?: boolean; locked?: boolean; label?: string;
}) {
  const mail = `mailto:${store.contactEmail}?subject=${encodeURIComponent(`Plan change: ${entry.name}`)}`;
  const badge = entry.badge || (entry.recommended ? "Recommended" : "");
  return <div className={`panel billing-card ${entry.recommended ? "recommended" : ""} ${compact ? "compact" : ""}`}>
    <div className="billing-card-top">
      <strong>{entry.name}</strong>
      {badge && <span className="billing-card-label">{badge}</span>}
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
          ? extra ? (onChoose ? <button className="button secondary" onClick={onChoose} disabled={!quote}>Add to my plan</button> : <div className="billing-hint">Add it when you choose a plan</div>)
            : current ? <button className="button secondary" disabled>Your plan</button>
            : locked ? <div className="billing-hint">Your next period is already paid for</div>
            : <button className="button" onClick={onChoose} disabled={!quote}><CreditCard size={16} strokeWidth={1.5} /> {label}</button>
          : <><button className="button secondary" disabled aria-describedby={`soon-${entry.itemId}`}>Pay online soon</button><div id={`soon-${entry.itemId}`} className="billing-hint">Contact Zyva support to change your plan meanwhile</div></>}
    </div>
  </div>;
}

type ServerQuote = {
  purpose: "NEW" | "RENEWAL" | "CHANGE"; interval: Interval; startsAt: string | null;
  lines: Array<{ itemId: string; name: string; kind: string; quantity: number; netPaise: number; gstPaise: number; totalPaise: number }>;
  netPaise: number; gstPaise: number; totalPaise: number;
  proration: null | { share: number; periodEnd: string; currentNetPaise: number; newNetPaise: number };
};

/**
 * The confirmation before paying. Every amount shown comes from the server's quote for this basket
 * (with an upgrade's share of the period), so what the customer sees is what Cashfree is asked for.
 */
function Checkout({ orgId, store, basket, setBasket, onClose }: { orgId: string; store: NonNullable<Billing["storefront"]>; basket: Basket; setBasket: (b: Basket) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [quote, setQuote] = useState<ServerQuote | null>(null);
  const [refused, setRefused] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);

  const offered = (e: Entry) => e.quotes.find((q) => q.interval === basket.interval);
  const extras = store.items.filter((e) => e.kind !== "PLAN" && offered(e));
  const chosen = extras.filter((e) => basket.extras[e.itemId]);
  const body = JSON.stringify({ planItemId: basket.plan.itemId, interval: basket.interval, extras: chosen.map((e) => ({ itemId: e.itemId, quantity: basket.extras[e.itemId] })) });

  useEffect(() => {
    let current = true;
    setQuote(null); setRefused("");
    const timer = setTimeout(() => {
      api<ServerQuote>(`/organisations/${orgId}/billing/quote`, { method: "POST", body })
        .then((q) => { if (current) setQuote(q); })
        .catch((e) => { if (current) setRefused(e instanceof Error ? e.message : "This can't be paid for online"); });
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [orgId, body]);

  const toggle = (e: Entry, on: boolean) => {
    const next = { ...basket.extras };
    if (on) next[e.itemId] = 1; else delete next[e.itemId];
    setBasket({ ...basket, extras: next });
  };
  const quantity = (e: Entry, n: number) => setBasket({ ...basket, extras: { ...basket.extras, [e.itemId]: Math.max(1, Math.min(100, n || 1)) } });

  async function pay(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const order = await api<{ orderId: string; mode: "sandbox" | "production"; paymentSessionId: string }>(`/organisations/${orgId}/billing/checkout`, {
        method: "POST", body: JSON.stringify({ ...JSON.parse(body), phone }),
      });
      const cashfree = await loadCashfree();
      // Leaves for Cashfree's payment page; it sends the customer back to ?order=<id>.
      await cashfree({ mode: order.mode }).checkout({ paymentSessionId: order.paymentSessionId, redirectTarget: "_self" });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Payment could not be started");
      setBusy(false);
    }
  }

  const title = quote?.purpose === "CHANGE" ? `Upgrade to ${basket.plan.name}` : quote?.purpose === "RENEWAL" ? `Renew with ${basket.plan.name}` : `Pay for ${basket.plan.name}`;
  const gstRate = (basket.plan.quotes[0]?.gstRateBasisPoints ?? 0) / 100;
  return <dialog ref={dialog} className="billing-dialog" onClose={onClose} aria-labelledby="checkout-title">
    <form onSubmit={pay}>
      <h2 id="checkout-title">{title}</h2>
      <p className="panel-description">
        {quote?.purpose === "CHANGE" && quote.proration
          ? <>Your plan changes as soon as you pay. You pay the difference for the {Math.round(quote.proration.share * 100)}% of your period left, until {day(quote.proration.periodEnd)}.</>
          : quote?.purpose === "RENEWAL" && quote.startsAt
            ? <>{basket.interval === "MONTHLY" ? "One month" : "One year"} from {day(quote.startsAt)}. Any change of plan or extras starts then.</>
            : <>{basket.interval === "MONTHLY" ? "For one month" : "For one year"}.</>}
        {" "}Nothing is charged automatically.
      </p>
      {refused ? <div className="billing-notice amber" role="status"><span>{refused}</span></div>
        : !quote ? <p className="panel-description" role="status">Working out the amount…</p>
        : <dl className="billing-receipt billing-dialog-lines">
          {quote.purpose === "CHANGE" && quote.proration
            ? <>
              <div><dt>{quote.lines.map((l) => `${l.name}${l.quantity > 1 ? ` × ${l.quantity}` : ""}`).join(", ")}, a {per(basket.interval)}</dt><dd>{inr(quote.proration.newNetPaise)}</dd></div>
              <div><dt>Less what you have now, a {per(basket.interval)}</dt><dd>−{inr(quote.proration.currentNetPaise)}</dd></div>
              <div><dt>For the {Math.round(quote.proration.share * 100)}% of the period left</dt><dd>{inr(quote.netPaise)}</dd></div>
            </>
            : quote.lines.map((l) => <div key={l.itemId}><dt>{l.name}{l.quantity > 1 ? ` × ${l.quantity}` : ""}</dt><dd>{inr(l.netPaise)}</dd></div>)}
          <div><dt>GST {gstRate}%</dt><dd>{inr(quote.gstPaise)}</dd></div>
          <div className="billing-total"><dt>Total</dt><dd>{inr(quote.totalPaise)}</dd></div>
        </dl>}
      {extras.length > 0 && <fieldset className="billing-extras">
        <legend>Extras</legend>
        {extras.map((e) => <div key={e.itemId} className="billing-extra">
          <label><input type="checkbox" checked={Boolean(basket.extras[e.itemId])} onChange={(ev) => toggle(e, ev.target.checked)} /> {e.name} <span className="billing-per">{inr(offered(e)!.totalPaise)} a {per(basket.interval)}</span></label>
          {e.kind === "ADDON" && basket.extras[e.itemId] ? <input type="number" min={1} max={100} aria-label={`How many ${e.name}`} value={basket.extras[e.itemId]} onChange={(ev) => quantity(e, Number(ev.target.value))} /> : null}
        </div>)}
      </fieldset>}
      <label className="field billing-phone"><span>Mobile number</span>
        <input type="tel" inputMode="tel" autoComplete="tel" required value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="98765 43210" aria-describedby="phone-hint" />
        <small id="phone-hint" className="billing-hint">Cashfree asks for it to confirm the payment</small>
      </label>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="billing-dialog-actions">
        <button type="button" className="button secondary" onClick={() => dialog.current?.close()} disabled={busy}>Cancel</button>
        <button className="button" disabled={busy || !quote}><CreditCard size={16} strokeWidth={1.5} /> {busy ? "Opening Cashfree…" : quote ? `Pay ${inr(quote.totalPaise)}` : "Pay"}</button>
      </div>
      {store.paymentMode === "sandbox" && <p className="billing-hint">Test mode: no real money is taken</p>}
    </form>
  </dialog>;
}

type CashfreeFactory = (options: { mode: "sandbox" | "production" }) => { checkout: (options: { paymentSessionId: string; redirectTarget: "_self" }) => Promise<unknown> };
/** Cashfree's checkout script, loaded only when someone pays. */
function loadCashfree(): Promise<CashfreeFactory> {
  const w = window as unknown as { Cashfree?: CashfreeFactory };
  if (w.Cashfree) return Promise.resolve(w.Cashfree);
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://sdk.cashfree.com/js/v3/cashfree.js";
    script.async = true;
    script.onload = () => w.Cashfree ? resolve(w.Cashfree) : reject(new Error("Cashfree could not be loaded"));
    script.onerror = () => reject(new Error("Cashfree could not be loaded. Check your connection and try again."));
    document.head.appendChild(script);
  });
}

/** Back from Cashfree (?order=…): asks the server until the payment is settled, then says how it went. */
function Returned({ orgId, onSettled }: { orgId: string; onSettled: () => void }) {
  const [order, setOrder] = useState<OrderStatus | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("order");
    if (!id || !/^[A-Za-z0-9_-]{3,45}$/.test(id)) return;
    let stopped = false;
    let tries = 0;
    setWaiting(true);
    const check = async () => {
      if (stopped) return;
      try {
        const o = await api<OrderStatus>(`/organisations/${orgId}/billing/orders/${id}`);
        setOrder(o);
        if (o.status !== "CREATED") { setWaiting(false); if (o.status === "PAID") onSettled(); return; }
      } catch { /* try again */ }
      if (++tries >= 10) { setWaiting(false); setGaveUp(true); return; }
      setTimeout(check, 3000);
    };
    void check();
    return () => { stopped = true; };
  }, [orgId, onSettled]);

  const dismiss = () => { window.history.replaceState(null, "", window.location.pathname); setOrder(null); setGaveUp(false); };
  if (!order && !waiting && !gaveUp) return null;
  const [tone, text] =
    waiting ? ["", "Checking your payment with Cashfree…"]
    : order?.status === "PAID" ? (order.needsAttention || !order.applied
      ? ["amber", `Payment of ${inr(order.totalPaise)} received. Our team will finish setting up your plan shortly.`]
      : ["green", `Payment of ${inr(order.totalPaise)} received. ${order.purpose === "RENEWAL" ? "Your plan is renewed." : "Your plan is active."}`])
    : order?.status === "FAILED" ? ["red", "The payment didn't go through. Nothing was charged. You can try again."]
    : order?.status === "EXPIRED" || order?.status === "CANCELLED" ? ["red", "This payment was not completed. You can start again."]
    : ["amber", "We haven't had confirmation from Cashfree yet. If you paid, this page will update within a few minutes."];
  return <div className={`billing-notice ${tone}`} role="status" aria-live="polite">
    <span>{text}</span>
    {!waiting && <button className="button secondary" onClick={dismiss}>Dismiss</button>}
  </div>;
}

type Profile = { legalName: string; gstin: string | null; addressLine1: string; addressLine2: string | null; city: string; stateCode: string; postalCode: string };
type ProfileView = { profile: (Profile & { updatedAt: string }) | null; suggested: { legalName: string; gstin: string | null; stateCode: string | null }; states: Record<string, string> };

/** The organisation's details for its GST invoices. Optional: without them an invoice names the organisation only. */
function BillingDetails({ orgId }: { orgId: string }) {
  const [view, setView] = useState<ProfileView | null>(null);
  const [form, setForm] = useState<Record<keyof Profile, string> | null>(null);
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState<{ kind: "error" | "ok"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const fill = (v: ProfileView) => {
    const p = v.profile;
    setForm({ legalName: p?.legalName ?? v.suggested.legalName, gstin: p?.gstin ?? v.suggested.gstin ?? "", addressLine1: p?.addressLine1 ?? "", addressLine2: p?.addressLine2 ?? "", city: p?.city ?? "", stateCode: p?.stateCode ?? v.suggested.stateCode ?? "", postalCode: p?.postalCode ?? "" });
  };
  useEffect(() => { api<ProfileView>(`/organisations/${orgId}/billing/profile`).then((v) => { setView(v); fill(v); }).catch(() => undefined); }, [orgId]);

  async function save(event: FormEvent) {
    event.preventDefault(); if (!form) return;
    setSaving(true); setStatus(null);
    try {
      const v = await api<ProfileView>(`/organisations/${orgId}/billing/profile`, { method: "PUT", body: JSON.stringify({ ...form, gstin: form.gstin.trim() || null, addressLine2: form.addressLine2.trim() || undefined }) });
      setView(v); fill(v); setEditing(false); setStatus({ kind: "ok", text: "Saved. Invoices issued from now on use these details." });
    } catch (e) { setStatus({ kind: "error", text: e instanceof Error ? e.message : "Could not save" }); }
    finally { setSaving(false); }
  }

  if (!view || !form) return <div className="panel"><div className="panel-title">Billing details</div><p className="panel-description" role="status">Loading…</p></div>;
  const p = view.profile;
  const set = (key: keyof Profile) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  return <div className="panel">
    <div className="panel-title">Billing details</div>
    {status && <p className={status.kind === "error" ? "error-box" : "panel-description"} role={status.kind === "error" ? "alert" : "status"}>{status.text}</p>}
    {!editing && <>
      {p ? <div className="billing-address">
        <strong>{p.legalName}</strong><span>{p.addressLine1}</span>{p.addressLine2 && <span>{p.addressLine2}</span>}
        <span>{p.city} {p.postalCode}, {view.states[p.stateCode]}</span><span>{p.gstin ? `GSTIN ${p.gstin}` : "No GSTIN"}</span>
      </div> : <p className="panel-description">Add your legal name, address and GSTIN to have them on your invoices, so you can claim input tax credit. Without them, invoices show your organisation&apos;s name only.</p>}
      <button className="button secondary" style={{ marginTop: 12 }} onClick={() => setEditing(true)}>{p ? "Change" : "Add billing details"}</button>
    </>}
    {editing && <form onSubmit={save} className="grant-form">
      <label className="field"><span>Legal name</span><input required minLength={2} maxLength={200} value={form.legalName} onChange={set("legalName")} autoComplete="organization" /></label>
      <label className="field"><span>GSTIN (optional)</span><input maxLength={15} value={form.gstin} onChange={(e) => setForm({ ...form, gstin: e.target.value.toUpperCase(), stateCode: /^[0-9]{2}/.test(e.target.value) && view.states[e.target.value.slice(0, 2)] ? e.target.value.slice(0, 2) : form.stateCode })} placeholder="15 characters" autoCapitalize="characters" spellCheck={false} /></label>
      <label className="field"><span>Address</span><input required minLength={3} maxLength={200} value={form.addressLine1} onChange={set("addressLine1")} autoComplete="address-line1" /></label>
      <label className="field"><span>Address line 2 (optional)</span><input maxLength={200} value={form.addressLine2} onChange={set("addressLine2")} autoComplete="address-line2" /></label>
      <div className="admin-form">
        <label className="field"><span>City</span><input required minLength={2} maxLength={100} value={form.city} onChange={set("city")} autoComplete="address-level2" /></label>
        <label className="field"><span>PIN code</span><input required inputMode="numeric" pattern="[1-9][0-9]{5}" maxLength={6} value={form.postalCode} onChange={set("postalCode")} autoComplete="postal-code" /></label>
      </div>
      <label className="field"><span>State</span><select required value={form.stateCode} onChange={set("stateCode")}>
        <option value="">Choose</option>
        {Object.entries(view.states).sort((a, b) => a[1].localeCompare(b[1])).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
      </select></label>
      <p className="panel-description form-note">Your state decides how GST is shown: CGST and SGST within the same state as Zyva, IGST otherwise. Invoices already issued don&apos;t change.</p>
      <div className="admin-inline">
        <button className="button" disabled={saving}>{saving ? "Saving…" : "Save"}</button>
        <button type="button" className="button secondary" onClick={() => { fill(view); setEditing(false); setStatus(null); }}>Cancel</button>
      </div>
    </form>}
  </div>;
}

function Invoices({ orgId }: { orgId: string }) {
  const [rows, setRows] = useState<Array<{ kind: "invoice" | "credit_note"; id: string; number: string; issuedAt: string; totalPaise: number; against: string | null }> | null>(null);
  useEffect(() => { api<{ data: NonNullable<typeof rows> }>(`/organisations/${orgId}/billing/invoices`).then((r) => setRows(r.data)).catch(() => setRows([])); }, [orgId]);
  return <div className="panel">
    <div className="panel-title">Invoices</div>
    {!rows && <p className="panel-description" role="status">Loading…</p>}
    {rows?.length === 0 && <div className="empty"><div className="empty-icon"><FileText size={17} /></div><strong>No invoices yet</strong><p>Each payment gets a GST invoice here, ready to download.</p></div>}
    {rows && rows.length > 0 && <div className="activity-list billing-invoices">{rows.map((r) => <div className="activity-item billing-invoice-row" key={r.id}>
      <div><div className="activity-text"><a className="text-link" href={r.kind === "credit_note" ? `/settings/billing/invoice?credit=${r.id}` : `/settings/billing/invoice?id=${r.id}`}><FileText size={14} aria-hidden style={{ verticalAlign: "-2px", marginRight: 6 }} /><span className="invoice-no">{r.number}</span></a></div>
        <div className="activity-time">{day(r.issuedAt)}{r.kind === "credit_note" ? ` · Credit note against ${r.against}` : ""}</div></div>
      <div className="activity-text" style={{ fontVariantNumeric: "tabular-nums" }}>{r.kind === "credit_note" ? `−${inr(r.totalPaise)}` : inr(r.totalPaise)}</div>
    </div>)}</div>}
  </div>;
}
