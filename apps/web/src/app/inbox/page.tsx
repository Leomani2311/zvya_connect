"use client";

import { FormEvent, KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Check, CheckCheck, Clock, FileText, Inbox as InboxIcon, MessageCircle, RotateCcw, Search, Send, Sparkles, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Person = { id: string; fullName: string };
type Last = { body: string; direction: "INBOUND" | "OUTBOUND"; status: string; createdAt: string } | null;
type Summary = {
  id: string; channel: string; status: "OPEN" | "RESOLVED"; unreadCount: number; lastMessageAt: string; lastInboundAt: string | null; windowOpen: boolean;
  customer: { id: string; fullName: string; phone: string | null; email: string | null; status: string; source: string | null };
  assignedUser: Person | null; last: Last;
};
type Msg = { id: string; direction: "INBOUND" | "OUTBOUND"; body: string; status: string; error: string | null; blockedReason: string | null; createdAt: string; campaignId: string | null; template: { name: string } | null; sentBy: string | null };
type Thread = Summary & { windowClosesAt: string | null; canReply: { ok: true } | { ok: false; reason: string }; messages: Msg[]; truncated: boolean };
type Counts = { open: number; mine: number; unassigned: number; unread: number };
type Channel = { channel: string; configured: boolean; active: boolean; verified?: boolean };
type Template = { id: string; name: string; channel: string };
type Member = { userId: string; fullName: string; status: string };
type View = "mine" | "unassigned" | "all";

const POLL_MS = 15_000;
const time = (iso: string) => {
  const d = new Date(iso), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
  if (now.getTime() - d.getTime() < 6 * 86_400_000) return d.toLocaleDateString("en-IN", { weekday: "short" });
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
};
const initials = (name: string) => name.replace(/^\+/, "").split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase();
const left = (until: string | null) => {
  if (!until) return "";
  const ms = new Date(until).getTime() - Date.now();
  if (ms <= 0) return "";
  const h = Math.floor(ms / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000);
  return h ? `${h} h ${m} min` : `${m} min`;
};

export default function InboxPage() {
  const orgId = useOrganisationId();
  // Static export: the open conversation is in the query string (/inbox?c=…).
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setSelected(new URLSearchParams(window.location.search).get("c"));
    read(); window.addEventListener("popstate", read); return () => window.removeEventListener("popstate", read);
  }, []);
  const base = `/organisations/${orgId}/inbox`;
  const [view, setView] = useState<View>("all");
  const [status, setStatus] = useState<"OPEN" | "RESOLVED">("OPEN");
  const [q, setQ] = useState("");
  const [list, setList] = useState<Summary[] | null>(null);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [channel, setChannel] = useState<Channel | null>(null);
  const [denied, setDenied] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    try {
      const query = new URLSearchParams({ view, status, ...(q.trim() ? { q: q.trim() } : {}) });
      const [page, c] = await Promise.all([api<{ data: Summary[] }>(`${base}/conversations?${query}`), api<Counts>(`${base}/counts`)]);
      setList(page.data); setCounts(c); setDenied("");
    } catch (e) { setDenied(e instanceof Error ? e.message : "The Inbox isn't available"); }
  }, [orgId, base, view, status, q]);
  useEffect(() => { const t = setTimeout(() => void load(), q ? 250 : 0); return () => clearTimeout(t); }, [load, q]);
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === "visible") void load(); }, POLL_MS); return () => clearInterval(t); }, [load]);
  useEffect(() => {
    if (!orgId) return;
    api<Channel[]>(`/organisations/${orgId}/messaging/channels`).then((all) => setChannel(all.find((c) => c.channel === "WHATSAPP") ?? null)).catch(() => setChannel(null));
  }, [orgId]);

  const open = (id: string | null) => { window.history.replaceState(null, "", id ? `/inbox?c=${encodeURIComponent(id)}` : "/inbox"); setSelected(id); };
  const ready = channel?.configured && channel.active && channel.verified;

  return <AppShell section="Inbox">
    {denied ? <div className="panel"><div className="empty"><div className="empty-icon"><InboxIcon size={17} /></div><strong>The Inbox isn&apos;t available</strong><p>{denied}</p></div></div>
    : <div className="inbox">
      <aside className="inbox-list" aria-label="Conversations">
        <div className="inbox-list-head">
          <h1>Inbox</h1>
          <div className="segmented" role="group" aria-label="Status">
            <button type="button" aria-pressed={status === "OPEN"} onClick={() => setStatus("OPEN")}>Open</button>
            <button type="button" aria-pressed={status === "RESOLVED"} onClick={() => setStatus("RESOLVED")}>Resolved</button>
          </div>
        </div>
        <nav className="tab-bar inbox-tabs" aria-label="Assigned">
          {([["mine", "Mine", counts?.mine], ["unassigned", "Unassigned", counts?.unassigned], ["all", "All", counts?.open]] as const).map(([k, l, n]) =>
            <button key={k} type="button" className={`tab ${view === k ? "active" : ""}`} aria-pressed={view === k} onClick={() => setView(k)}>{l}{status === "OPEN" && n !== undefined && <span className="tab-count">{n}</span>}</button>)}
        </nav>
        <label className="inbox-search"><Search size={14} aria-hidden="true" /><input type="search" placeholder="Search name or phone" aria-label="Search conversations" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        {channel && !ready && <div className="inbox-setup"><TriangleAlert size={14} aria-hidden="true" /><span>{!channel.configured ? "WhatsApp isn't connected, so no messages arrive yet." : !channel.active ? "WhatsApp is turned off." : "Your WhatsApp number isn't verified yet, so customer messages can't arrive."} <Link className="customer-link" href="/settings/integrations/messaging">Set up WhatsApp</Link></span></div>}
        <ul className="inbox-items">
          {list === null ? [0, 1, 2].map((i) => <li key={i} className="inbox-item"><span className="skeleton" style={{ width: "70%", height: 12 }} /></li>)
          : !list.length ? <li className="inbox-none">{q ? "No conversations match." : status === "RESOLVED" ? "No resolved conversations." : view === "mine" ? "Nothing assigned to you." : view === "unassigned" ? "Every conversation has someone on it." : "No open conversations. When a customer messages your WhatsApp number, it appears here."}</li>
          : list.map((c) => <li key={c.id}>
            <button type="button" className={`inbox-item ${selected === c.id ? "on" : ""} ${c.unreadCount ? "unread" : ""}`} aria-current={selected === c.id ? "true" : undefined} onClick={() => open(c.id)}>
              <span className="inbox-avatar" aria-hidden="true">{initials(c.customer.fullName)}</span>
              <span className="inbox-item-main">
                <span className="inbox-item-top"><strong>{c.customer.fullName}</strong><time dateTime={c.lastMessageAt}>{time(c.lastMessageAt)}</time></span>
                <span className="inbox-item-bottom"><span className="inbox-preview">{c.last ? `${c.last.direction === "OUTBOUND" ? "You: " : ""}${c.last.body}` : ""}</span>{c.unreadCount > 0 && <span className="inbox-unread" aria-label={`${c.unreadCount} unread`}>{c.unreadCount}</span>}</span>
              </span>
            </button>
          </li>)}
        </ul>
      </aside>
      {selected && orgId ? <ThreadView key={selected} orgId={orgId} id={selected} onChanged={load} onClose={() => open(null)} />
        : <section className="inbox-empty"><div className="empty"><div className="empty-icon"><MessageCircle size={17} /></div><strong>Pick a conversation</strong><p>Customer messages to your WhatsApp number appear on the left. Reply within 24 hours of their last message, or send an approved template after that.</p></div></section>}
    </div>}
  </AppShell>;
}

function ThreadView({ orgId, id, onChanged, onClose }: { orgId: string; id: string; onChanged: () => Promise<void>; onClose: () => void }) {
  const base = `/organisations/${orgId}/inbox/conversations/${id}`;
  const [thread, setThread] = useState<Thread | null>(null);
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [members, setMembers] = useState<Member[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [ai, setAi] = useState<{ on: boolean; name: string } | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);

  const load = useCallback(async () => {
    try {
      const t = await api<Thread>(base); setThread(t); setError("");
      if (t.unreadCount > 0) { await api(`${base}/read`, { method: "POST" }).catch(() => undefined); void onChanged(); }
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to open the conversation"); }
  }, [base, onChanged]);
  useEffect(() => { void load(); const t = setInterval(() => { if (document.visibilityState === "visible") void load(); }, POLL_MS); return () => clearInterval(t); }, [load]);
  useEffect(() => {
    api<{ members: Member[] }>(`/organisations/${orgId}/team`).then((t) => setMembers(t.members.filter((m) => m.status === "ACTIVE"))).catch(() => setMembers([]));
    api<{ provider: string; replySuggestions: boolean }>(`/organisations/${orgId}/ai/settings`)
      .then((s) => setAi({ on: s.replySuggestions, name: ({ PLATFORM: "Zyva's AI", ANTHROPIC: "Claude", OPENAI: "ChatGPT", GOOGLE: "Gemini" } as Record<string, string>)[s.provider] ?? "AI" }))
      .catch(() => setAi(null));
    api<{ user: { id: string } }>("/auth/me").then((r) => setMe(r.user.id)).catch(() => setMe(null));
  }, [orgId]);
  useEffect(() => { const n = thread?.messages.length ?? 0; if (n !== lastCount.current) { lastCount.current = n; end.current?.scrollIntoView({ block: "end" }); } }, [thread]);

  async function change(body: { status?: "OPEN" | "RESOLVED"; assignedUserId?: string | null }) {
    setError("");
    try { await api(base, { method: "PATCH", body: JSON.stringify(body) }); await load(); await onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to save"); }
  }
  async function send(e?: FormEvent) {
    e?.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true); setError("");
    try { await api(`${base}/messages`, { method: "POST", body: JSON.stringify({ body: text }) }); setText(""); await load(); await onChanged(); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to send"); } finally { setBusy(false); }
  }
  async function suggest() {
    setSuggesting(true); setError("");
    try { const r = await api<{ suggestion: string }>(`${base}/suggest-reply`, { method: "POST" }); setText(r.suggestion); }
    catch (err) { setError(err instanceof Error ? err.message : "Couldn't get a suggestion"); } finally { setSuggesting(false); }
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } };

  const days = useMemo(() => {
    const out: Array<[string, Msg[]]> = [];
    for (const m of thread?.messages ?? []) {
      const d = new Date(m.createdAt).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" });
      const last = out.at(-1); if (last?.[0] === d) last[1].push(m); else out.push([d, [m]]);
    }
    return out;
  }, [thread]);

  if (!thread) return <section className="inbox-thread">{error ? <div className="empty"><strong>Couldn&apos;t open this conversation</strong><p>{error}</p><button className="button secondary" onClick={onClose}>Back to the Inbox</button></div> : <div style={{ padding: 24 }}><span className="skeleton" style={{ width: "40%", height: 14 }} /></div>}</section>;
  const c = thread.customer;
  const remaining = thread.windowOpen ? left(thread.windowClosesAt) : "";

  return <>
    <section className="inbox-thread" aria-label={`Conversation with ${c.fullName}`}>
      <header className="inbox-thread-head">
        <button type="button" className="icon-button small inbox-back" aria-label="Back to conversations" onClick={onClose}><ArrowLeft size={16} /></button>
        <span className="inbox-avatar" aria-hidden="true">{initials(c.fullName)}</span>
        <div className="inbox-thread-title"><strong>{c.fullName}</strong><span>WhatsApp{c.phone ? ` · ${c.phone}` : ""}</span></div>
        {thread.status === "OPEN"
          ? <button className="button secondary compact" onClick={() => void change({ status: "RESOLVED" })}><Check size={14} /> Resolve</button>
          : <button className="button secondary compact" onClick={() => void change({ status: "OPEN" })}><RotateCcw size={14} /> Reopen</button>}
      </header>
      <div className="inbox-messages">
        {thread.truncated && <p className="inbox-day">Showing the latest 200 messages</p>}
        {days.map(([day, msgs]) => <div key={day}>
          <p className="inbox-day">{day}</p>
          {msgs.map((m) => <div key={m.id} className={`bubble-row ${m.direction === "INBOUND" ? "in" : "out"}`}>
            <div className={`bubble ${m.status === "FAILED" || m.status === "BLOCKED" ? "failed" : ""}`}>
              {m.template && <span className="bubble-tag"><FileText size={11} aria-hidden="true" /> {m.campaignId ? "Campaign" : "Template"}: {m.template.name}</span>}
              <p>{m.body}</p>
              <span className="bubble-meta">
                {m.direction === "OUTBOUND" && m.sentBy && <span>{m.sentBy} · </span>}
                <time dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}</time>
                {m.direction === "OUTBOUND" && <Tick status={m.status} />}
              </span>
              {(m.error || m.blockedReason) && <span className="bubble-error">{m.blockedReason ?? m.error}</span>}
            </div>
          </div>)}
        </div>)}
        <div ref={end} />
      </div>
      {error && <div className="error-box" role="alert" style={{ margin: "0 16px 8px" }}>{error}</div>}
      {!thread.canReply.ok ? <div className="inbox-closed"><TriangleAlert size={14} aria-hidden="true" /> You can&apos;t message this customer: {thread.canReply.reason.toLowerCase()}.</div>
      : thread.windowOpen ? <form className="composer" onSubmit={(e) => void send(e)}>
        <textarea aria-label="Reply" rows={2} maxLength={4096} placeholder="Write a reply. Enter sends, Shift+Enter adds a line" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} />
        <div className="composer-foot">
          <span className="composer-window"><Clock size={12} aria-hidden="true" /> {remaining ? `Free replies for ${remaining} more` : "Reply window open"}</span>
          {ai?.on && <span className="composer-ai-note" title={`The last 20 messages and your published Company knowledge are sent to ${ai.name}. Nothing is sent to the customer until you press Send.`}>Sends this chat to {ai.name}</span>}
          {ai?.on && <button type="button" className="button secondary compact composer-ai" disabled={suggesting || busy} onClick={() => void suggest()}><Sparkles size={14} aria-hidden="true" /> {suggesting ? "Thinking…" : text.trim() ? "Suggest again" : "Suggest reply"}</button>}
          <button className="button compact" disabled={busy || !text.trim()}><Send size={14} /> {busy ? "Sending…" : "Send"}</button>
        </div>
      </form>
      : <TemplateSend orgId={orgId} customerId={c.id} onSent={async () => { await load(); await onChanged(); }} />}
    </section>
    <aside className="inbox-side" aria-label="Details">
      <div className="inbox-side-block">
        <span className="inbox-avatar large" aria-hidden="true">{initials(c.fullName)}</span>
        <strong className="inbox-side-name">{c.fullName}</strong>
        <Link className="customer-link" href={`/customers/view?id=${encodeURIComponent(c.id)}`}>Open customer</Link>
      </div>
      <dl className="inbox-facts">
        {c.phone && <div><dt>Phone</dt><dd>{c.phone}</dd></div>}
        {c.email && <div><dt>Email</dt><dd>{c.email}</dd></div>}
        <div><dt>Source</dt><dd>{c.source ?? "—"}</dd></div>
        <div><dt>Status</dt><dd>{thread.status === "OPEN" ? "Open" : "Resolved"}</dd></div>
      </dl>
      <div className="field">
        <label htmlFor="assignee">Assigned to</label>
        <select id="assignee" className="select-control" value={thread.assignedUser?.id ?? ""} onChange={(e) => void change({ assignedUserId: e.target.value || null })}>
          <option value="">No one</option>
          {thread.assignedUser && !members.some((m) => m.userId === thread.assignedUser!.id) && <option value={thread.assignedUser.id}>{thread.assignedUser.fullName}</option>}
          {members.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}{m.userId === me ? " (you)" : ""}</option>)}
        </select>
        {me && thread.assignedUser?.id !== me && <button type="button" className="chip-button" style={{ justifySelf: "start" }} onClick={() => void change({ assignedUserId: me })}>Assign to me</button>}
      </div>
    </aside>
  </>;
}

function Tick({ status }: { status: string }) {
  if (status === "READ") return <CheckCheck size={13} className="tick read" aria-label="Read" />;
  if (status === "DELIVERED") return <CheckCheck size={13} className="tick" aria-label="Delivered" />;
  if (status === "SENT") return <Check size={13} className="tick" aria-label="Sent" />;
  if (status === "QUEUED") return <Clock size={12} className="tick" aria-label="Sending" />;
  return <TriangleAlert size={12} className="tick bad" aria-label={status === "BLOCKED" ? "Not sent" : "Failed"} />;
}

/** After the 24-hour window, WhatsApp allows only approved templates: pick one and send it. */
function TemplateSend({ orgId, customerId, onSent }: { orgId: string; customerId: string; onSent: () => Promise<void> }) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    api<Template[]>(`/organisations/${orgId}/messaging/templates?sendable=true`).then((all) => { const wa = all.filter((t) => t.channel === "WHATSAPP"); setTemplates(wa); setPick(wa[0]?.id ?? ""); }).catch(() => setTemplates([]));
  }, [orgId]);
  async function send(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { await api(`/organisations/${orgId}/messages`, { method: "POST", body: JSON.stringify({ customerId, templateId: pick }) }); await onSent(); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to send"); } finally { setBusy(false); }
  }
  return <form className="composer closed" onSubmit={(e) => void send(e)}>
    <p className="composer-note"><Clock size={13} aria-hidden="true" /> It&apos;s been more than 24 hours since the customer&apos;s last message. WhatsApp allows only an approved template until they reply.</p>
    {templates === null ? <span className="skeleton" style={{ width: "40%", height: 12 }} />
      : !templates.length ? <p className="composer-note">No published WhatsApp templates yet. <Link className="customer-link" href="/settings/templates">Add one</Link></p>
      : <div className="composer-foot">
        <select className="select-control" aria-label="Template" value={pick} onChange={(e) => setPick(e.target.value)}>{templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
        <button className="button compact" disabled={busy || !pick}><Send size={14} /> {busy ? "Sending…" : "Send template"}</button>
      </div>}
    {error && <div className="error-box" role="alert">{error}</div>}
  </form>;
}
