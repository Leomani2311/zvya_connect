"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { StatusBadge, day, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Run = (a: () => Promise<unknown>, done: string) => Promise<boolean>;
type Option = { id: string; kind: "PLAN" | "MODULE" | "BUNDLE" | "ADDON"; code: string; name: string };
type Item = { id: string; itemId: string; kind: Option["kind"]; code: string; name: string; quantity: number; addedAt: string; removedAt: string | null };
type Subscription = {
  id: string; status: "TRIALING" | "ACTIVE" | "PAST_DUE" | "CANCELLED" | "EXPIRED"; source: "TRIAL" | "COMPLIMENTARY" | "MANUAL" | "ONLINE"; live: boolean;
  currentPeriodStart: string; currentPeriodEnd: string | null; trialEndsAt: string | null; cancelAtPeriodEnd: boolean; endedAt: string | null; items: Item[];
};
type Change = { id: string; action: string; reason: string; createdAt: string; actor: { fullName: string } | null };
type Payment = {
  orderId: string; method: "CASHFREE" | "MANUAL"; purpose: "NEW" | "RENEWAL" | "CHANGE"; status: "CREATED" | "FAILED" | "PAID" | "EXPIRED" | "CANCELLED";
  interval: "MONTHLY" | "ANNUAL"; totalPaise: number; reference: string | null; paidAt: string | null; appliedAt: string | null; switchAt: string | null;
  problem: string | null; createdAt: string; items: Array<{ name: string; quantity: number }>; invoice: { id: string; number: string } | null;
  refundedPaise: number; refundablePaise: number; refunds: Refund[];
};
type Refund = {
  id: string; refundId: string; method: "CASHFREE" | "MANUAL"; amountPaise: number; reason: string; reference: string | null; endSubscription: boolean;
  status: "PENDING" | "SUCCEEDED" | "FAILED"; providerStatus: string | null; statusDescription: string | null; createdAt: string; completedAt: string | null;
  creditNote: { id: string; number: string } | null;
};
const REFUND_STATUS: Record<Refund["status"], string> = { PENDING: "refund pending", SUCCEEDED: "refunded", FAILED: "refund failed" };
type View = { subscription: Subscription | null; changes: Change[]; options: { trialDays: number; plans: Option[]; extras: Option[] }; payments: Payment[] };

const STATUS: Record<Subscription["status"], string> = { TRIALING: "trial", ACTIVE: "active", PAST_DUE: "past due", CANCELLED: "cancelled", EXPIRED: "expired" };
const SOURCE: Record<Subscription["source"], string> = { TRIAL: "Trial", COMPLIMENTARY: "Complimentary", MANUAL: "Paid (recorded by Zyva)", ONLINE: "Paid online" };
const ACTION: Record<string, string> = {
  created: "Started", cancelled: "Cancelled", cancel_scheduled: "Set to end with its period", item_added: "Added", item_removed: "Removed",
  renewed: "Renewed", changed: "Upgraded", items_switched: "New period's items started", past_due: "Payment due", expired: "Ended",
};
const PURPOSE: Record<Payment["purpose"], string> = { NEW: "New plan", RENEWAL: "Renewal", CHANGE: "Upgrade" };
const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const KIND: Record<Option["kind"], string> = { PLAN: "Plan", MODULE: "Module", BUNDLE: "Bundle", ADDON: "Add-on" };

/**
 * The organisation's catalogue subscription (Sprint 5). Admins start trials and complimentary
 * subscriptions here; paid ones start from a confirmed payment, which arrives later.
 */
export function OrgSubscription({ tenantId, manage, recordPayments = false, refundPayments = false, deleted, run }: { tenantId: string; manage: boolean; recordPayments?: boolean; refundPayments?: boolean; deleted: boolean; run: Run }) {
  const [view, setView] = useState<View | null>(null);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<"" | "start" | "add" | "cancel" | "payment">("");
  const [refunding, setRefunding] = useState<string | null>(null);
  const path = `/platform/tenants/${tenantId}/subscription`;
  const load = useCallback(async () => {
    try { setView(await api<View>(path)); setFailed(false); } catch { setFailed(true); }
  }, [path]);
  useEffect(() => { void load(); }, [load]);
  const act = async (request: () => Promise<unknown>, done: string) => {
    const okay = await run(request, done);
    if (okay) { setMode(""); await load(); }
    return okay;
  };

  if (failed) return <div className="panel"><div className="panel-title">Subscription</div><p className="panel-description">The subscription could not be loaded.</p></div>;
  if (!view) return <div className="panel"><div className="panel-title">Subscription</div><p className="panel-description">Loading…</p></div>;
  const s = view.subscription;
  const live = s?.live ? s : null;
  const current = s?.items.filter((i) => !i.removedAt) ?? [];
  const canChange = manage && !deleted;

  return <div className="panel">
    <div className="panel-heading"><div className="panel-title">Subscription</div>
      {!mode && <div className="admin-inline">
        {recordPayments && !deleted && <button className="chip-button" onClick={() => setMode("payment")}>Record payment</button>}
        {canChange && (live
          ? <><button className="chip-button" onClick={() => setMode("add")}>Add extra</button><button className="chip-button danger" onClick={() => setMode("cancel")}>Cancel</button></>
          : <button className="chip-button" onClick={() => setMode("start")}>Start</button>)}
      </div>}
    </div>
    {s ? <>
      <p className="panel-description">
        <StatusBadge status={STATUS[s.status]} /> {SOURCE[s.source]} since {day(s.currentPeriodStart)}
        {s.endedAt ? `, ended ${day(s.endedAt)}` : s.currentPeriodEnd ? `, ${s.cancelAtPeriodEnd || (s.source !== "MANUAL" && s.source !== "ONLINE") ? "ends" : "paid until"} ${day(s.currentPeriodEnd)}` : ", no end date"}.
        {s.cancelAtPeriodEnd && !s.endedAt ? " Set to end then." : ""}
      </p>
      <div className="activity-list">{(s.live ? current : s.items).map((i) => <ItemRow key={i.id} item={i} removable={canChange && !!live && i.kind !== "PLAN" && !i.removedAt} path={path} act={act} />)}</div>
    </> : <p className="panel-description">None, so the legacy plan and switches apply.</p>}
    <p className="panel-description" style={{ marginTop: 12 }}>While it is in force, it decides the organisation&apos;s modules, features and limits. When it ends, only core modules remain and no data is deleted. Paid subscriptions start from a confirmed payment: online by the customer, or recorded here.</p>

    {mode === "start" && <StartForm view={view} path={path} act={act} onCancel={() => setMode("")} />}
    {mode === "add" && live && <AddForm options={view.options.extras.filter((o) => !current.some((i) => i.itemId === o.id))} path={path} act={act} onCancel={() => setMode("")} />}
    {mode === "payment" && <PaymentForm view={view} path={path} act={act} onCancel={() => setMode("")} />}
    {mode === "cancel" && live && <CancelForm subscription={live} path={path} act={act} onCancel={() => setMode("")} />}

    {view.payments.length > 0 && <>
      <div className="panel-title" style={{ marginTop: 16, fontSize: 14 }}>Payments</div>
      {recordPayments && view.payments.some((p) => p.appliedAt && !p.invoice) && <div className="admin-inline" style={{ marginBottom: 8 }}>
        <span className="panel-description" style={{ margin: 0 }}>Some payments have no invoice: they were made before Zyva&apos;s invoice details were set up.</span>
        <button className="chip-button" onClick={() => void act(() => api(`/platform/tenants/${tenantId}/invoices/issue`, { method: "POST" }), "Invoices issued, dated today.")}>Issue missing invoices</button>
      </div>}
      <div className="activity-list">{view.payments.map((p) => <div className="activity-item" key={p.orderId}><div>
        <div className="activity-text">
          {PURPOSE[p.purpose]}: {inr(p.totalPaise)}, {p.items.map((i) => `${i.name}${i.quantity > 1 ? ` × ${i.quantity}` : ""}`).join(", ")}
          {" "}<StatusBadge status={p.problem ? "needs attention" : p.status === "PAID" ? "paid" : p.status.toLowerCase()} />
        </div>
        <div className="activity-time">
          {p.method === "MANUAL" ? `Recorded, reference ${p.reference}` : `Cashfree ${p.orderId}`} · {when(p.paidAt ?? p.createdAt)}
          {p.switchAt ? ` · items switch ${day(p.switchAt)}` : ""}
          {p.invoice && <> · <a className="text-link" href={`/platform/organisations/invoice?org=${tenantId}&id=${p.invoice.id}`}>Invoice <span className="invoice-no">{p.invoice.number}</span></a></>}
          {refundPayments && p.refundablePaise > 0 && refunding !== p.orderId && <> · <button className="link-button" onClick={() => setRefunding(p.orderId)}>Refund</button></>}
        </div>
        {p.problem && <div className="activity-time danger-text">{p.problem}</div>}
        {p.refunds.map((r) => <div className="refund-line" key={r.id}>
          <span><StatusBadge status={REFUND_STATUS[r.status]} /> {inr(r.amountPaise)}{r.endSubscription ? ", ends the plan" : ""}: {r.reason}</span>
          <span className="activity-time">
            {r.method === "MANUAL" ? `Paid back, reference ${r.reference}` : `Cashfree ${r.refundId}`} · {when(r.completedAt ?? r.createdAt)}
            {r.status === "FAILED" && r.statusDescription ? ` · ${r.statusDescription}` : ""}
            {r.creditNote && <> · <a className="text-link" href={`/platform/organisations/invoice?org=${tenantId}&credit=${r.creditNote.id}`}>Credit note <span className="invoice-no">{r.creditNote.number}</span></a></>}
            {refundPayments && r.status === "PENDING" && <> · <button className="link-button" onClick={() => void run(async () => { await api(`/platform/tenants/${tenantId}/refunds/${r.id}/check`, { method: "POST" }); await load(); }, "Checked with Cashfree.")}>Check status</button></>}
          </span>
        </div>)}
        {refunding === p.orderId && <RefundForm payment={p} path={`/platform/tenants/${tenantId}/payments/${p.orderId}/refunds`} act={act} onDone={() => setRefunding(null)} />}
      </div></div>)}</div>
    </>}

    {view.changes.length > 0 && <details style={{ marginTop: 12 }}>
      <summary className="panel-description" style={{ cursor: "pointer" }}>History ({view.changes.length})</summary>
      <div className="activity-list">{view.changes.map((c) => <div className="activity-item" key={c.id}><div>
        <div className="activity-text">{ACTION[c.action] ?? c.action}: {c.reason}</div>
        <div className="activity-time">{c.actor?.fullName ?? "Zyva (automatic)"} · {when(c.createdAt)}</div></div></div>)}</div>
    </details>}
  </div>;
}

type Act = (request: () => Promise<unknown>, done: string) => Promise<boolean>;
const post = (url: string, body: unknown) => () => api(url, { method: "POST", body: JSON.stringify(body) });

function ItemRow({ item, removable, path, act }: { item: Item; removable: boolean; path: string; act: Act }) {
  const [removing, setRemoving] = useState(false);
  const [reason, setReason] = useState("");
  return <div className="activity-item" style={{ alignItems: "flex-start" }}>
    <div style={{ flex: 1 }}>
      <div className="activity-text"><strong>{item.name}</strong>{item.quantity > 1 ? ` × ${item.quantity}` : ""} <span className="muted">{KIND[item.kind]}</span>{item.removedAt && <> <StatusBadge status="removed" /></>}</div>
      <div className="activity-time">Added {day(item.addedAt)}{item.removedAt ? ` · removed ${day(item.removedAt)}` : ""}</div>
      {removing && <form className="admin-inline" style={{ marginTop: 8 }} onSubmit={(e: FormEvent) => { e.preventDefault(); void act(post(`${path}/items/${item.id}/remove`, { reason: reason.trim() }), `${item.name} removed.`); }}>
        <input className="select-control" required minLength={5} maxLength={500} autoFocus placeholder="Why remove it" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason for removing" />
        <button className="button danger-text" disabled={reason.trim().length < 5}>Remove</button><button type="button" className="button secondary" onClick={() => setRemoving(false)}>Cancel</button>
      </form>}
    </div>
    {removable && !removing && <button className="chip-button danger" onClick={() => setRemoving(true)}>Remove</button>}
  </div>;
}

function StartForm({ view, path, act, onCancel }: { view: View; path: string; act: Act; onCancel: () => void }) {
  const [form, setForm] = useState({ source: "COMPLIMENTARY" as "TRIAL" | "COMPLIMENTARY", planItemId: view.options.plans[0]?.id ?? "", endsAt: "", reason: "" });
  const [busy, setBusy] = useState(false);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  if (!view.options.plans.length) return <div className="grant-form"><p className="panel-description">No plan can be used yet. Plans need to be active, not placeholders, with a published version (Plans &amp; pricing).</p>
    <button type="button" className="button secondary" onClick={onCancel}>Close</button></div>;
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    await act(post(path, { source: form.source, planItemId: form.planItemId, reason: form.reason.trim(),
      ...(form.source === "COMPLIMENTARY" && form.endsAt ? { endsAt: new Date(`${form.endsAt}T23:59:59`).toISOString() } : {}) }),
    form.source === "TRIAL" ? `${view.options.trialDays}-day trial started.` : "Complimentary subscription started.");
    setBusy(false);
  }
  return <form className="grant-form" onSubmit={submit}>
    <div className="admin-form">
      <label className="field"><span>Type</span><select value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value as typeof form.source })}>
        <option value="COMPLIMENTARY">Complimentary (free)</option><option value="TRIAL">Trial ({view.options.trialDays} days)</option></select></label>
      <label className="field"><span>Plan</span><select value={form.planItemId} onChange={(e) => setForm({ ...form, planItemId: e.target.value })}>{view.options.plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      {form.source === "COMPLIMENTARY" && <label className="field"><span>Until (optional)</span><input type="date" min={tomorrow} value={form.endsAt} onChange={(e) => setForm({ ...form, endsAt: e.target.value })} /></label>}
    </div>
    <label className="field"><span>Reason</span><input required minLength={5} maxLength={500} placeholder="e.g. partner agreement 12" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
    <div className="admin-inline"><button className="button" disabled={busy || !form.planItemId || form.reason.trim().length < 5}>{busy ? "Starting…" : "Start"}</button>
      <button type="button" className="button secondary" onClick={onCancel}>Cancel</button></div>
  </form>;
}

function AddForm({ options, path, act, onCancel }: { options: Option[]; path: string; act: Act; onCancel: () => void }) {
  const [form, setForm] = useState({ itemId: options[0]?.id ?? "", quantity: "1", reason: "" });
  const chosen = options.find((o) => o.id === form.itemId);
  if (!options.length) return <div className="grant-form"><p className="panel-description">No active module, bundle or add-on can be added.</p><button type="button" className="button secondary" onClick={onCancel}>Close</button></div>;
  return <form className="grant-form" onSubmit={(e: FormEvent) => { e.preventDefault(); void act(post(`${path}/items`, { itemId: form.itemId, quantity: Number(form.quantity), reason: form.reason.trim() }), `${chosen?.name ?? "Extra"} added.`); }}>
    <div className="admin-form">
      <label className="field"><span>Extra</span><select value={form.itemId} onChange={(e) => setForm({ ...form, itemId: e.target.value })}>{options.map((o) => <option key={o.id} value={o.id}>{o.name} ({KIND[o.kind].toLowerCase()})</option>)}</select></label>
      {chosen?.kind === "ADDON" && <label className="field"><span>Quantity</span><input type="number" required min={1} max={1000} value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} /></label>}
    </div>
    <label className="field"><span>Reason</span><input required minLength={5} maxLength={500} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
    <div className="admin-inline"><button className="button" disabled={form.reason.trim().length < 5}>Add</button><button type="button" className="button secondary" onClick={onCancel}>Cancel</button></div>
  </form>;
}

function CancelForm({ subscription, path, act, onCancel }: { subscription: Subscription; path: string; act: Act; onCancel: () => void }) {
  const canWait = !!subscription.currentPeriodEnd && !subscription.cancelAtPeriodEnd;
  const [form, setForm] = useState({ atPeriodEnd: canWait, reason: "" });
  return <form className="grant-form" onSubmit={(e: FormEvent) => { e.preventDefault(); void act(post(`${path}/cancel`, { atPeriodEnd: form.atPeriodEnd, reason: form.reason.trim() }), form.atPeriodEnd ? "It will end with its period." : "Subscription cancelled."); }}>
    {canWait && <label className="field"><span>When</span><select value={form.atPeriodEnd ? "end" : "now"} onChange={(e) => setForm({ ...form, atPeriodEnd: e.target.value === "end" })}>
      <option value="end">At the end of the period ({day(subscription.currentPeriodEnd!)})</option><option value="now">Now</option></select></label>}
    <label className="field"><span>Reason</span><input required minLength={5} maxLength={500} autoFocus value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
    <div className="admin-inline"><button className="button danger-text" disabled={form.reason.trim().length < 5}>{form.atPeriodEnd ? "End with period" : "Cancel now"}</button>
      <button type="button" className="button secondary" onClick={onCancel}>Keep it</button></div>
  </form>;
}

/**
 * A bank transfer or cheque received outside Cashfree. The server prices it from the catalogue; the
 * amount entered must match, and its message says what it should be when it does not.
 */
function PaymentForm({ view, path, act, onCancel }: { view: View; path: string; act: Act; onCancel: () => void }) {
  const today = new Date().toISOString().slice(0, 10);
  const [form, setForm] = useState({ planItemId: view.options.plans[0]?.id ?? "", interval: "MONTHLY" as "MONTHLY" | "ANNUAL", amount: "", reference: "", receivedOn: today, reason: "" });
  const [extras, setExtras] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  if (!view.options.plans.length) return <div className="grant-form"><p className="panel-description">No plan can be sold yet (Plans &amp; pricing).</p><button type="button" className="button secondary" onClick={onCancel}>Close</button></div>;
  const paise = Math.round(Number(form.amount) * 100);
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true);
    await act(post(`${path}/payments`, {
      planItemId: form.planItemId, interval: form.interval, extras: Object.entries(extras).map(([itemId, quantity]) => ({ itemId, quantity })),
      amountPaise: paise, reference: form.reference.trim(), receivedOn: new Date(`${form.receivedOn}T12:00:00`).toISOString(), reason: form.reason.trim(),
    }), "Payment recorded.");
    setBusy(false);
  }
  return <form className="grant-form" onSubmit={submit}>
    <p className="panel-description">Record money already received. It starts a paid plan (replacing a trial) or renews the paid one from the end of its period, at catalogue prices with GST.</p>
    <div className="admin-form">
      <label className="field"><span>Plan</span><select value={form.planItemId} onChange={(e) => setForm({ ...form, planItemId: e.target.value })}>{view.options.plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <label className="field"><span>Period</span><select value={form.interval} onChange={(e) => setForm({ ...form, interval: e.target.value as typeof form.interval })}><option value="MONTHLY">One month</option><option value="ANNUAL">One year</option></select></label>
    </div>
    {view.options.extras.length > 0 && <fieldset className="billing-extras"><legend>Extras</legend>
      {view.options.extras.map((o) => <div key={o.id} className="billing-extra">
        <label><input type="checkbox" checked={Boolean(extras[o.id])} onChange={(e) => { const next = { ...extras }; if (e.target.checked) next[o.id] = 1; else delete next[o.id]; setExtras(next); }} /> {o.name} ({KIND[o.kind].toLowerCase()})</label>
        {o.kind === "ADDON" && extras[o.id] ? <input type="number" min={1} max={1000} aria-label={`How many ${o.name}`} value={extras[o.id]} onChange={(e) => setExtras({ ...extras, [o.id]: Math.max(1, Number(e.target.value) || 1) })} /> : null}
      </div>)}
    </fieldset>}
    <div className="admin-form">
      <label className="field"><span>Amount received (₹, with GST)</span><input required inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
      <label className="field"><span>Bank or cheque reference</span><input required minLength={3} maxLength={100} value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} /></label>
      <label className="field"><span>Received on</span><input type="date" required max={today} value={form.receivedOn} onChange={(e) => setForm({ ...form, receivedOn: e.target.value })} /></label>
    </div>
    <label className="field"><span>Reason</span><input required minLength={5} maxLength={500} placeholder="e.g. NEFT received, invoice 2027-014" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
    <div className="admin-inline"><button className="button" disabled={busy || !form.planItemId || !(paise >= 100) || form.reference.trim().length < 3 || form.reason.trim().length < 5}>{busy ? "Recording…" : "Record payment"}</button>
      <button type="button" className="button secondary" onClick={onCancel}>Cancel</button></div>
  </form>;
}

/** Refund all or part of a paid payment: through Cashfree, or recorded as paid back by bank. */
function RefundForm({ payment, path, act, onDone }: { payment: Payment; path: string; act: (request: () => Promise<unknown>, done: string) => Promise<boolean>; onDone: () => void }) {
  const [form, setForm] = useState({ amount: (payment.refundablePaise / 100).toFixed(2), reason: "", reference: "", endSubscription: false });
  const [busy, setBusy] = useState(false);
  const paise = Math.round(Number(form.amount) * 100);
  const manual = payment.method === "MANUAL";
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    const body = { amountPaise: paise, reason: form.reason.trim(), endSubscription: form.endSubscription, ...(manual ? { reference: form.reference.trim() } : {}) };
    const okay = await act(() => api(path, { method: "POST", body: JSON.stringify(body) }), manual ? "Refund recorded, credit note issued." : "Refund sent to Cashfree. The credit note is issued when the money is returned.");
    setBusy(false);
    if (okay) onDone();
  }
  return <form className="grant-form" onSubmit={submit}>
    <p className="panel-description">{manual
      ? "Record money already paid back by bank transfer. The credit note is issued at once."
      : "Cashfree returns the money to the card or UPI account that paid. The credit note is issued once Cashfree confirms it."} Up to {inr(payment.refundablePaise)} can be refunded.</p>
    <div className="admin-form">
      <label className="field"><span>Amount (₹, with GST)</span><input required inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
      {manual && <label className="field"><span>Bank reference of the money paid back</span><input required minLength={3} maxLength={100} value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} /></label>}
    </div>
    <label className="field"><span>Reason (shown on the credit note)</span><input required minLength={5} maxLength={500} placeholder="e.g. Cancelled within the first week" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
    <fieldset className="refund-choice"><legend>The plan paid for</legend>
      <label><input type="radio" name="end" checked={!form.endSubscription} onChange={() => setForm({ ...form, endSubscription: false })} /> Keep it running</label>
      <label><input type="radio" name="end" checked={form.endSubscription} onChange={() => setForm({ ...form, endSubscription: true })} /> End it when the money is returned (core modules stay, no data is deleted)</label>
    </fieldset>
    <div className="admin-inline">
      <button className="button danger" disabled={busy || !(paise >= 100) || paise > payment.refundablePaise || form.reason.trim().length < 5 || (manual && form.reference.trim().length < 3)}>{busy ? "Refunding…" : `Refund ${paise >= 100 ? inr(paise) : ""}`}</button>
      <button type="button" className="button secondary" onClick={onDone}>Cancel</button>
    </div>
  </form>;
}
