"use client";

import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CalendarClock, Check, Plus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SidePanel } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Customer = { id: string; fullName: string; phone: string | null };
type Task = { id: string; title: string; dueAt: string; status: string; customer: Customer | null; lead: { id: string; status: string } | null };
type Page<T> = { data: T[]; nextCursor: string | null };
type Group = "overdue" | "today" | "upcoming" | "done";
const GROUPS: Array<[Group, string]> = [["overdue", "Overdue"], ["today", "Today"], ["upcoming", "Upcoming"], ["done", "Done"]];
const pad = (n: number) => String(n).padStart(2, "0");
const localInput = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Open follow-ups load oldest first, so when some are left unloaded the last non-empty open group is the incomplete one. */
function lastOpenGroup(g: Record<Group, Task[]>): Group { return g.upcoming.length ? "upcoming" : g.today.length ? "today" : "overdue"; }
function groupOf(t: Task, now: Date): Group {
  if (t.status !== "OPEN") return "done";
  const due = new Date(t.dueAt);
  if (due < now) return "overdue";
  const end = new Date(now); end.setHours(23, 59, 59, 999);
  return due <= end ? "today" : "upcoming";
}
function dueText(iso: string, group: Group) {
  const d = new Date(iso);
  const t = d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  if (group === "today") return t;
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  if (group === "overdue") return days === 0 ? `Today, ${t}` : days === -1 ? `Yesterday, ${t}` : `${-days} days late`;
  if (days === 1) return `Tomorrow, ${t}`;
  return d.toLocaleDateString("en-IN", { weekday: days < 7 ? "short" : undefined, day: "numeric", month: "short" }) + `, ${t}`;
}

export default function TasksPage() {
  const orgId = useOrganisationId();
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [tab, setTab] = useState<Group | "">("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [completing, setCompleting] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      // Open follow-ups (oldest due first), then those completed in the last 7 days.
      const recent = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const [open, done, c] = await Promise.all([
        api<Page<Task>>(`/organisations/${orgId}/tasks?status=OPEN&limit=100`),
        api<Page<Task>>(`/organisations/${orgId}/tasks?status=COMPLETED&dueAfter=${encodeURIComponent(recent)}&limit=50`),
        api<Page<Customer>>(`/organisations/${orgId}/customers?limit=100`),
      ]);
      setTasks([...open.data, ...done.data.reverse()]); setCustomers(c.data); setMoreOpen(Boolean(open.nextCursor));
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load follow-ups"); setTasks([]); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);

  const grouped = useMemo(() => {
    const now = new Date();
    const g: Record<Group, Task[]> = { overdue: [], today: [], upcoming: [], done: [] };
    for (const t of tasks ?? []) g[groupOf(t, now)].push(t);
    return g;
  }, [tasks]);
  // Start on the most urgent group that has something in it.
  useEffect(() => { if (tasks && !tab) setTab(grouped.overdue.length ? "overdue" : grouped.today.length ? "today" : "upcoming"); }, [tasks, tab, grouped]);

  async function complete(id: string) {
    setError(""); setCompleting(id);
    try { await api(`/organisations/${orgId}/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status: "COMPLETED" }) }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to complete follow-up"); } finally { setCompleting(""); }
  }
  const list = tab ? grouped[tab] : [];

  return <AppShell section="Follow-ups">
    <div className="page-head">
      <div><h1>Follow-ups</h1><p>The next thing to do for each customer, so nobody is left waiting.</p></div>
      <button className="button" onClick={() => setAdding(true)}><Plus size={15} /> Add follow-up</button>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    <div className="tabs-row" role="tablist" aria-label="Follow-ups">
      {GROUPS.map(([g, label]) => <button key={g} type="button" role="tab" aria-selected={tab === g} className={`tab-pill ${g === "overdue" && grouped.overdue.length ? "alert" : ""}`} onClick={() => setTab(g)}>
        {label}<span className="tab-count">{grouped[g].length}{moreOpen && g !== "done" && grouped[g].length && g === lastOpenGroup(grouped) ? "+" : ""}</span></button>)}
    </div>

    <div className="panel flush">
      {tasks === null ? <div className="table-skeleton" role="status" aria-label="Loading">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton" style={{ height: 14, width: `${85 - i * 8}%` }} />)}</div>
      : list.length ? <ul className="task-list">{list.map((t) => <li key={t.id} className={t.status !== "OPEN" ? "done" : ""}>
        <button type="button" className={`task-tick ${t.status !== "OPEN" ? "on" : ""}`} disabled={t.status !== "OPEN" || completing === t.id} aria-label={t.status === "OPEN" ? `Mark ${t.title} done` : `${t.title} is done`} onClick={() => void complete(t.id)}><Check size={13} /></button>
        <span className="plain-main"><span className="plain-title">{t.title}</span>
          <span className="plain-meta">{t.customer ? <Link href={`/customers/view?id=${t.customer.id}`} className="customer-link">{t.customer.fullName}</Link> : "Linked lead"}{t.customer?.phone ? ` · ${t.customer.phone}` : ""}</span></span>
        <span className={`plain-side ${tab === "overdue" ? "late" : ""}`}>{t.status !== "OPEN" ? "Done" : dueText(t.dueAt, tab as Group)}</span>
      </li>)}</ul>
      : <div className="empty"><div className="empty-icon">{tab === "overdue" || tab === "today" ? <Check size={18} /> : <CalendarClock size={18} />}</div>
        <strong>{tab === "overdue" ? "Nothing overdue" : tab === "today" ? "Nothing else due today" : tab === "done" ? "Nothing completed this week" : "Nothing planned"}</strong>
        <p>{tab === "done" ? "Follow-ups you complete show here for 7 days." : "Add a follow-up after an enquiry so the next step isn't forgotten."}</p>
        {tab !== "done" && <button className="button secondary" onClick={() => setAdding(true)}>Add follow-up</button>}</div>}
    </div>

    {adding && <AddTask organisationId={orgId} customers={customers} onClose={() => setAdding(false)} onSaved={async () => { setAdding(false); setTab(""); await load(); }} />}
  </AppShell>;
}

function AddTask({ organisationId, customers, onClose, onSaved }: { organisationId: string; customers: Customer[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const [form, setForm] = useState(() => { const t = new Date(Date.now() + 86_400_000); t.setHours(10, 0, 0, 0); return { title: "", customerId: customers[0]?.id ?? "", dueAt: localInput(t) }; });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const quick = (hours: number) => { const t = new Date(Date.now() + hours * 3600_000); t.setMinutes(0, 0, 0); setForm({ ...form, dueAt: localInput(t) }); };
  async function submit(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try { await api(`/organisations/${organisationId}/tasks`, { method: "POST", body: JSON.stringify({ ...form, dueAt: new Date(form.dueAt).toISOString() }) }); await onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to create follow-up"); } finally { setBusy(false); }
  }
  return <SidePanel title="Add follow-up" onClose={onClose}>
    {customers.length ? <form className="side-panel-body" onSubmit={submit}>
      {error && <div className="error-box" role="alert">{error}</div>}
      <div className="field"><label htmlFor="task-title">What needs to happen?</label><input id="task-title" maxLength={180} required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Call back about their enquiry" /></div>
      <div className="field"><label htmlFor="task-customer">Customer</label><select id="task-customer" className="select-control" value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })}>{customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}{c.phone ? ` · ${c.phone}` : ""}</option>)}</select></div>
      <div className="field"><label htmlFor="task-due">Due</label><input id="task-due" type="datetime-local" required value={form.dueAt} onChange={(e) => setForm({ ...form, dueAt: e.target.value })} />
        <div className="reason-grid" style={{ marginTop: 8 }}>{[[1, "In an hour"], [3, "In 3 hours"], [24, "Tomorrow"], [72, "In 3 days"], [168, "Next week"]].map(([h, l]) => <button type="button" key={h} className="reason-chip" onClick={() => quick(h as number)}>{l}</button>)}</div></div>
      <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Add follow-up"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
    </form> : <div className="side-panel-body"><div className="empty"><strong>Add a customer first</strong><p>Follow-ups are linked to customers and leads.</p></div></div>}
  </SidePanel>;
}
