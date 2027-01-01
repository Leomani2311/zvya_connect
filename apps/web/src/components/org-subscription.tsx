"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { StatusBadge, day, when } from "@/components/platform-shell";
import { api } from "@/lib/api";

type Run = (a: () => Promise<unknown>, done: string) => Promise<boolean>;
type Option = { id: string; kind: "PLAN" | "MODULE" | "BUNDLE" | "ADDON"; code: string; name: string };
type Item = { id: string; itemId: string; kind: Option["kind"]; code: string; name: string; quantity: number; addedAt: string; removedAt: string | null };
type Subscription = {
  id: string; status: "TRIALING" | "ACTIVE" | "PAST_DUE" | "CANCELLED" | "EXPIRED"; source: "TRIAL" | "COMPLIMENTARY" | "MANUAL"; live: boolean;
  currentPeriodStart: string; currentPeriodEnd: string | null; trialEndsAt: string | null; cancelAtPeriodEnd: boolean; endedAt: string | null; items: Item[];
};
type Change = { id: string; action: string; reason: string; createdAt: string; actor: { fullName: string } | null };
type View = { subscription: Subscription | null; changes: Change[]; options: { trialDays: number; plans: Option[]; extras: Option[] } };

const STATUS: Record<Subscription["status"], string> = { TRIALING: "trial", ACTIVE: "active", PAST_DUE: "past due", CANCELLED: "cancelled", EXPIRED: "expired" };
const SOURCE: Record<Subscription["source"], string> = { TRIAL: "Trial", COMPLIMENTARY: "Complimentary", MANUAL: "Paid (manual)" };
const ACTION: Record<string, string> = { created: "Started", cancelled: "Cancelled", cancel_scheduled: "Set to end with its period", item_added: "Added", item_removed: "Removed" };
const KIND: Record<Option["kind"], string> = { PLAN: "Plan", MODULE: "Module", BUNDLE: "Bundle", ADDON: "Add-on" };

/**
 * The organisation's catalogue subscription (Sprint 5). Admins start trials and complimentary
 * subscriptions here; paid ones start from a confirmed payment, which arrives later.
 */
export function OrgSubscription({ tenantId, manage, deleted, run }: { tenantId: string; manage: boolean; deleted: boolean; run: Run }) {
  const [view, setView] = useState<View | null>(null);
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<"" | "start" | "add" | "cancel">("");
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
      {canChange && !mode && (live
        ? <div className="admin-inline"><button className="chip-button" onClick={() => setMode("add")}>Add extra</button><button className="chip-button danger" onClick={() => setMode("cancel")}>Cancel</button></div>
        : <button className="chip-button" onClick={() => setMode("start")}>Start</button>)}
    </div>
    {s ? <>
      <p className="panel-description">
        <StatusBadge status={STATUS[s.status]} /> {SOURCE[s.source]} since {day(s.currentPeriodStart)}
        {s.endedAt ? `, ended ${day(s.endedAt)}` : s.currentPeriodEnd ? `, ${s.cancelAtPeriodEnd || s.source !== "MANUAL" ? "ends" : "renews"} ${day(s.currentPeriodEnd)}` : ", no end date"}.
        {s.cancelAtPeriodEnd && !s.endedAt ? " Set to end then." : ""}
      </p>
      <div className="activity-list">{(s.live ? current : s.items).map((i) => <ItemRow key={i.id} item={i} removable={canChange && !!live && i.kind !== "PLAN" && !i.removedAt} path={path} act={act} />)}</div>
    </> : <p className="panel-description">None, so the legacy plan and switches apply.</p>}
    <p className="panel-description" style={{ marginTop: 12 }}>While it is in force, it decides the organisation&apos;s modules, features and limits. When it ends, only core modules remain and no data is deleted. Paid subscriptions start from a confirmed payment, which comes later.</p>

    {mode === "start" && <StartForm view={view} path={path} act={act} onCancel={() => setMode("")} />}
    {mode === "add" && live && <AddForm options={view.options.extras.filter((o) => !current.some((i) => i.itemId === o.id))} path={path} act={act} onCancel={() => setMode("")} />}
    {mode === "cancel" && live && <CancelForm subscription={live} path={path} act={act} onCancel={() => setMode("")} />}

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
