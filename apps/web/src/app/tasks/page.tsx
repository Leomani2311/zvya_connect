"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { CalendarClock, Plus } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Customer = { id: string; fullName: string; phone: string | null };
type Task = { id: string; title: string; dueAt: string; status: string; customer: Customer | null; lead: { id: string; status: string } | null };
type Page<T> = { data: T[]; nextCursor: string | null };

export default function TasksPage() {
  const orgId = useOrganisationId();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ title: "", customerId: "", dueAt: "" });
  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      // Open follow-ups first (oldest due first), then those completed in the last 7 days, so old
      // completed tasks never push open ones off the list.
      const recent = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const [openPage, donePage, customerPage] = await Promise.all([
        api<Page<Task>>(`/organisations/${orgId}/tasks?status=OPEN&limit=100`),
        api<Page<Task>>(`/organisations/${orgId}/tasks?status=COMPLETED&dueAfter=${encodeURIComponent(recent)}&limit=50`),
        api<Page<Customer>>(`/organisations/${orgId}/customers?limit=100`),
      ]);
      setTasks([...openPage.data, ...donePage.data.reverse()]); setCustomers(customerPage.data);
      setForm((previous) => ({ ...previous, customerId: previous.customerId || customerPage.data[0]?.id || "" }));
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load follow-ups"); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError("");
    try { await api(`/organisations/${orgId}/tasks`, { method: "POST", body: JSON.stringify({ ...form, dueAt: new Date(form.dueAt).toISOString() }) }); setForm({ title: "", customerId: "", dueAt: "" }); setShowForm(false); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to create follow-up"); }
    finally { setBusy(false); }
  }
  async function complete(taskId: string) {
    setError("");
    try { await api(`/organisations/${orgId}/tasks/${taskId}`, { method: "PATCH", body: JSON.stringify({ status: "COMPLETED" }) }); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to complete follow-up"); }
  }

  return <AppShell section="Follow-ups">
    <div className="page-head"><div><div className="eyebrow">Team action list</div><h1>Follow-ups</h1><p className="subhead">Make the next customer action clear, assigned, and easy to complete.</p></div><button className="button" onClick={() => setShowForm((value) => !value)}><Plus size={15} /> Add follow-up</button></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {showForm && <div className="panel" style={{ marginBottom: 16 }}><div className="panel-title" style={{ marginBottom: 15 }}>New follow-up</div>{customers.length ? <form className="form-grid" onSubmit={create}>
      <div className="field"><label htmlFor="task-title">What needs to happen?</label><input id="task-title" maxLength={180} required value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Call back about enquiry" /></div>
      <div className="field"><label htmlFor="task-customer">Customer</label><select id="task-customer" className="select-control" value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })}>{customers.map((item) => <option key={item.id} value={item.id}>{item.fullName}</option>)}</select></div>
      <div className="field"><label htmlFor="task-due">Due date and time</label><input id="task-due" type="datetime-local" required value={form.dueAt} onChange={(e) => setForm({ ...form, dueAt: e.target.value })} /></div>
      <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Create follow-up"}</button><button type="button" className="button secondary" onClick={() => setShowForm(false)}>Cancel</button></div>
    </form> : <div className="empty"><strong>Add a customer first</strong><p>Follow-ups are linked to customer and lead records.</p></div>}</div>}
    <div className="panel"><div className="panel-heading"><div><div className="panel-title">Your follow-up list</div><div className="panel-description">Open tasks appear first by due date.</div></div><span className="badge">{tasks.filter((task) => task.status === "OPEN").length} open</span></div>
      {tasks.length ? tasks.map((task) => <div className="task-row" key={task.id}><input className="task-check" type="checkbox" checked={task.status === "COMPLETED"} disabled={task.status !== "OPEN"} onChange={() => void complete(task.id)} aria-label={`Complete ${task.title}`} /><div style={{ flex: 1 }}><div className="task-title">{task.title}</div><div className="task-meta">{task.customer?.fullName ?? "Linked lead"} · Due {new Date(task.dueAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div></div><span className={`badge ${task.status === "OPEN" && new Date(task.dueAt) < new Date() ? "amber" : task.status === "COMPLETED" ? "green" : ""}`}>{task.status === "OPEN" && new Date(task.dueAt) < new Date() ? "overdue" : task.status.toLowerCase()}</span></div>) : <div className="empty"><div className="empty-icon"><CalendarClock size={17} /></div><strong>No follow-ups yet</strong><p>Create a reminder after an enquiry so the next step does not get lost.</p><button className="button secondary" onClick={() => setShowForm(true)}>Create a follow-up</button></div>}
    </div>
  </AppShell>;
}
