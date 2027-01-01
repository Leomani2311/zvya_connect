"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ExternalLink, KeyRound, ListChecks, MapPin, Phone, Plus, Search, Star, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { SidePanel } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Place = { placeId: string; name: string; address: string | null; category: string | null; mapsUrl: string | null; closed: boolean; rating: number | null; ratingCount: number | null; website: string | null; phone?: string | null; internationalPhone?: string | null; city?: string | null };
type Result = Place & { savedTo: Array<{ id: string; name: string }> };
type Connection = { connected: boolean; keyHint?: string; requestCount?: number; lastUsedAt?: string | null };
type List = { id: string; name: string; total: number; new: number; contacted: number; notInterested: number; converted: number };
type Status = "NEW" | "CONTACTED" | "NOT_INTERESTED" | "CONVERTED";
type Prospect = { id: string; placeId: string; status: Status; notes: string | null; contactedAt: string | null; leadId: string | null; owner: { id: string; fullName: string } | null; place: Place | null };
type Page = { list: { id: string; name: string }; page: number; pageSize: number; total: number; connected: boolean; prospects: Prospect[] };

const STATUS: Record<Status, [string, string]> = { NEW: ["New", ""], CONTACTED: ["Contacted", "amber"], NOT_INTERESTED: ["Not interested", "grey"], CONVERTED: ["Lead", "green"] };
const Attribution = () => <span className="maps-attribution">Results from Google Maps</span>;

export default function ProspectingPage() {
  const orgId = useOrganisationId();
  const base = `/organisations/${orgId}/prospecting`;
  const [connection, setConnection] = useState<Connection | null>(null);
  const [lists, setLists] = useState<List[]>([]);
  const [view, setView] = useState<"find" | string>("find");
  const [denied, setDenied] = useState("");
  const [keyPanel, setKeyPanel] = useState(false);

  const loadLists = useCallback(async () => { if (orgId) setLists(await api<List[]>(`/organisations/${orgId}/prospecting/lists`)); }, [orgId]);
  const loadConnection = useCallback(async () => {
    if (!orgId) return;
    try { setConnection(await api<Connection>(`/organisations/${orgId}/prospecting/connection`)); await loadLists(); }
    catch (e) { setDenied(e instanceof Error ? e.message : "Prospecting isn't available"); }
  }, [orgId, loadLists]);
  useEffect(() => { void loadConnection(); }, [loadConnection]);

  return <AppShell section="Prospecting">
    <div className="page-head">
      <div><h1>Prospecting</h1><p>Find businesses on Google Maps, save them to lists and work through them. Turn a prospect into a lead once you&apos;ve spoken to them.</p></div>
      {connection?.connected && <button className="button secondary" onClick={() => setKeyPanel(true)}><KeyRound size={15} /> Maps key ···{connection.keyHint}</button>}
    </div>
    {denied ? <div className="panel"><div className="empty"><strong>Prospecting isn&apos;t available</strong><p>{denied}</p></div></div>
    : connection === null ? <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div>
    : !connection.connected ? <Setup base={base} onSaved={loadConnection} />
    : <div className="prospect-layout">
      <nav className="prospect-nav" aria-label="Prospecting">
        <button type="button" className={`prospect-nav-item ${view === "find" ? "on" : ""}`} onClick={() => setView("find")}><Search size={15} /><span>Find businesses</span></button>
        <div className="prospect-nav-head">Lists</div>
        {lists.map((l) => <button type="button" key={l.id} className={`prospect-nav-item ${view === l.id ? "on" : ""}`} onClick={() => setView(l.id)}><ListChecks size={15} /><span>{l.name}</span><span className="tab-count">{l.total}</span></button>)}
        {!lists.length && <p className="muted" style={{ fontSize: 12.5, padding: "0 8px" }}>Save search results to start a list.</p>}
      </nav>
      <div className="prospect-main">
        {view === "find" ? <Finder base={base} lists={lists} onSaved={loadLists} />
          : <ListView key={view} base={base} listId={view} onChanged={loadLists} onDeleted={async () => { setView("find"); await loadLists(); }} />}
      </div>
    </div>}
    {keyPanel && connection?.connected && <SidePanel title="Google Maps key" onClose={() => setKeyPanel(false)}><div className="side-panel-body">
      <dl className="lead-facts">
        <div><dt>Key</dt><dd>···{connection.keyHint}</dd></div>
        <div><dt>Requests to Google</dt><dd>{connection.requestCount?.toLocaleString("en-IN")}</dd></div>
        <div><dt>Last used</dt><dd>{connection.lastUsedAt ? new Date(connection.lastUsedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—"}</dd></div>
      </dl>
      <p className="form-hint">Google bills your Google Cloud account for these requests. Compare this count with your Google bill.</p>
      <KeyForm base={base} label="Replace key" onSaved={async () => { setKeyPanel(false); await loadConnection(); }} />
      <button className="chip-button danger" style={{ justifySelf: "start" }} onClick={async () => { if (!confirm("Remove the Maps key? Lists stay, but names and search need a key.")) return; await api(`${base}/connection`, { method: "DELETE" }).catch((e) => alert(e.message)); setKeyPanel(false); await loadConnection(); }}>Remove key</button>
    </div></SidePanel>}
  </AppShell>;
}

function KeyForm({ base, label, onSaved }: { base: string; label: string; onSaved: () => Promise<void> }) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try { await api(`${base}/connection`, { method: "PUT", body: JSON.stringify({ apiKey }) }); setApiKey(""); await onSaved(); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to save the key"); } finally { setBusy(false); }
  }
  return <form onSubmit={(e) => void save(e)} style={{ display: "grid", gap: 12 }}>
    <div className="field"><label htmlFor="maps-key">Google Maps API key</label><input id="maps-key" required autoComplete="off" spellCheck={false} value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="AIza…" /></div>
    {error && <div className="error-box" role="alert">{error}</div>}
    <div className="form-actions"><button className="button" disabled={busy || apiKey.length < 20}>{busy ? "Checking with Google…" : label}</button></div>
  </form>;
}

function Setup({ base, onSaved }: { base: string; onSaved: () => Promise<void> }) {
  return <div className="prospect-setup">
    <section className="panel">
      <div className="panel-title">Connect Google Maps</div>
      <p className="panel-description" style={{ marginBottom: 16 }}>Prospecting uses your own Google Maps key, so searches are billed to your Google Cloud account. Google gives a monthly free allowance.</p>
      <ol className="setup-steps">
        <li>In <a className="customer-link" href="https://console.cloud.google.com/" target="_blank" rel="noreferrer">Google Cloud</a>, create a project and turn on billing.</li>
        <li>Enable <strong>Places API (New)</strong> for the project.</li>
        <li>Create an API key, restrict it to Places API (New), and paste it below.</li>
      </ol>
      <KeyForm base={base} label="Check and save" onSaved={onSaved} />
      <p className="form-hint">Only someone who can manage integrations can add the key. It&apos;s stored encrypted and never shown again.</p>
    </section>
    <section className="panel">
      <div className="panel-title">How your data is kept</div>
      <ul className="plain-bullets">
        <li>Google lets you store a business&apos;s place ID, not its details. Saved prospects keep only that ID, with your status and notes.</li>
        <li>Names, addresses and phone numbers are looked up live each time you open a list.</li>
        <li>When you turn a prospect into a lead, you confirm the details, and from then on they&apos;re your own customer record.</li>
      </ul>
    </section>
  </div>;
}

function Finder({ base, lists, onSaved }: { base: string; lists: List[]; onSaved: () => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Result[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [target, setTarget] = useState(lists[0]?.id ?? "__new");
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { if (target !== "__new" && !lists.some((l) => l.id === target)) setTarget(lists[0]?.id ?? "__new"); }, [lists, target]);

  async function search(e: FormEvent | null, pageToken?: string) {
    e?.preventDefault(); setBusy(true); setError(""); setNote("");
    try {
      const found = await api<{ results: Result[]; nextPageToken: string | null }>(`${base}/search`, { method: "POST", body: JSON.stringify({ query, ...(pageToken ? { pageToken } : {}) }) });
      setResults(pageToken ? [...(results ?? []), ...found.results] : found.results); setNext(found.nextPageToken);
      if (!pageToken) setPicked([]);
    } catch (err) { setError(err instanceof Error ? err.message : "Search failed"); } finally { setBusy(false); }
  }
  async function save() {
    setBusy(true); setError(""); setNote("");
    try {
      let listId = target, listName = lists.find((l) => l.id === target)?.name ?? "";
      if (target === "__new") { const made = await api<{ id: string; name: string }>(`${base}/lists`, { method: "POST", body: JSON.stringify({ name: newName || query }) }); listId = made.id; listName = made.name; setTarget(made.id); setNewName(""); }
      const r = await api<{ added: number; alreadySaved: number }>(`${base}/lists/${listId}/prospects`, { method: "POST", body: JSON.stringify({ placeIds: picked }) });
      setNote(`${r.added} saved to ${listName}${r.alreadySaved ? ` (${r.alreadySaved} already there)` : ""}`);
      setResults((rs) => rs?.map((x) => picked.includes(x.placeId) && !x.savedTo.some((s) => s.id === listId) ? { ...x, savedTo: [...x.savedTo, { id: listId, name: listName }] } : x) ?? null);
      setPicked([]); await onSaved();
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to save"); } finally { setBusy(false); }
  }
  const toggle = (id: string) => setPicked((p) => p.includes(id) ? p.filter((x) => x !== id) : p.length >= 20 ? p : [...p, id]);

  return <>
    <form className="prospect-search" onSubmit={(e) => void search(e)}>
      <Search size={16} />
      <input aria-label="Search Google Maps" required minLength={2} maxLength={200} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Type of business and area, e.g. interior designers in Anna Nagar" />
      <button className="button" disabled={busy || query.trim().length < 2}>{busy && !results ? "Searching…" : "Search"}</button>
    </form>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
    {results === null ? <div className="panel"><div className="empty"><div className="empty-icon"><MapPin size={17} /></div><strong>Search Google Maps</strong><p>Describe the kind of business and where, the way you would in Maps. Pick the ones worth contacting and save them to a list.</p></div></div>
    : <section className="panel flush">
      <div className="result-bar">
        <span className="toolbar-count">{results.length} result{results.length === 1 ? "" : "s"}{picked.length ? ` · ${picked.length} selected` : ""}</span>
        <span className="toolbar-spacer" />
        {note && <span className="saved-note">{note}</span>}
        <select aria-label="Save to list" className="select-control compact" value={target} onChange={(e) => setTarget(e.target.value)}>{lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}<option value="__new">New list…</option></select>
        {target === "__new" && <input aria-label="New list name" className="select-control compact" style={{ width: 180 }} maxLength={120} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={query || "List name"} />}
        <button type="button" className="button compact" disabled={busy || !picked.length} onClick={() => void save()}><Plus size={14} /> Save {picked.length || ""}</button>
      </div>
      <ul className="result-list">{results.map((r) => <li key={r.placeId} className={picked.includes(r.placeId) ? "on" : ""}>
        <input type="checkbox" aria-label={`Select ${r.name}`} checked={picked.includes(r.placeId)} onChange={() => toggle(r.placeId)} />
        <div className="plain-main">
          <span className="plain-title">{r.name}{r.closed && <span className="badge grey" style={{ marginLeft: 8 }}>Closed</span>}</span>
          <span className="plain-meta">{[r.category, r.address].filter(Boolean).join(" · ")}</span>
          {r.savedTo.length > 0 && <span className="plain-meta saved-in">In {r.savedTo.map((s) => s.name).join(", ")}</span>}
        </div>
        <div className="result-side">
          {r.rating !== null && <span className="rating"><Star size={13} />{r.rating.toFixed(1)}<span className="muted"> ({r.ratingCount ?? 0})</span></span>}
          {r.website ? <a className="toolbar-link" href={r.website} target="_blank" rel="noreferrer">Website</a> : <span className="muted" style={{ fontSize: 12 }}>No website</span>}
          {r.mapsUrl && <a className="icon-button" aria-label={`Open ${r.name} in Google Maps`} href={r.mapsUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} /></a>}
        </div>
      </li>)}</ul>
      <div className="table-foot"><Attribution />{next && <button type="button" className="button secondary compact" disabled={busy} onClick={() => void search(null, next)}>{busy ? "Loading…" : "More results"}</button>}</div>
    </section>}
  </>;
}

function ListView({ base, listId, onChanged, onDeleted }: { base: string; listId: string; onChanged: () => Promise<void>; onDeleted: () => Promise<void> }) {
  const [data, setData] = useState<Page | null>(null);
  const [status, setStatus] = useState<"" | Status>("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try { setData(await api<Page>(`${base}/lists/${listId}/prospects?page=${page}${status ? `&status=${status}` : ""}`)); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to load the list"); }
  }, [base, listId, page, status]);
  useEffect(() => { void load(); }, [load]);
  async function setProspectStatus(id: string, next: Status) {
    try { await api(`${base}/prospects/${id}`, { method: "PATCH", body: JSON.stringify({ status: next }) }); await Promise.all([load(), onChanged()]); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to update"); }
  }
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return <>
    <div className="toolbar">
      <strong style={{ fontSize: 16 }}>{data?.list.name ?? "…"}</strong>
      <div className="segmented" role="group" aria-label="Status">{([["", "All"], ["NEW", "New"], ["CONTACTED", "Contacted"], ["NOT_INTERESTED", "Not interested"], ["CONVERTED", "Leads"]] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={status === k} onClick={() => { setStatus(k); setPage(1); }}>{l}</button>)}</div>
      <span className="toolbar-spacer" />
      <button type="button" className="icon-button" aria-label="Delete list" title="Delete list" onClick={async () => { if (!confirm("Delete this list and its prospects? Leads already made from it stay.")) return; try { await api(`${base}/lists/${listId}`, { method: "DELETE" }); await onDeleted(); } catch (e) { setError(e instanceof Error ? e.message : "Unable to delete"); } }}><Trash2 size={15} /></button>
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
    <section className="panel flush">
      {!data ? <div className="table-skeleton">{[0, 1, 2, 3].map((i) => <span key={i} className="skeleton" style={{ height: 14 }} />)}</div>
      : data.prospects.length ? <div className="table-wrap"><table><thead><tr><th>Business</th><th>Status</th><th>Owner</th><th>Notes</th></tr></thead><tbody>
        {data.prospects.map((p) => <tr key={p.id} className="clickable" onClick={() => setOpenId(p.id)}>
          <td><div className="plain-main"><span className="plain-title">{p.place?.name ?? "Details unavailable"}</span><span className="plain-meta">{p.place ? [p.place.category, p.place.address].filter(Boolean).join(" · ") : "Google Maps couldn't be reached"}</span></div></td>
          <td onClick={(e) => e.stopPropagation()}>{p.status === "CONVERTED" ? <span className="badge green">Lead</span>
            : <select aria-label="Status" className="select-control compact" value={p.status} onChange={(e) => void setProspectStatus(p.id, e.target.value as Status)}>{(["NEW", "CONTACTED", "NOT_INTERESTED"] as const).map((s) => <option key={s} value={s}>{STATUS[s][0]}</option>)}</select>}</td>
          <td>{p.owner?.fullName ?? "—"}</td>
          <td className="muted" style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.notes ?? ""}</td>
        </tr>)}
      </tbody></table></div>
      : <div className="empty"><strong>{status ? "No prospects with this status" : "This list is empty"}</strong><p>Save businesses to it from Find businesses.</p></div>}
      {data && <div className="table-foot"><Attribution />{pages > 1 && <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
        <button type="button" className="button secondary compact" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button><span className="muted">{page} of {pages}</span><button type="button" className="button secondary compact" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button>
      </span>}</div>}
    </section>
    {openId && <ProspectPanel base={base} id={openId} onClose={() => setOpenId("")} onChanged={async () => { await Promise.all([load(), onChanged()]); }} />}
  </>;
}

function ProspectPanel({ base, id, onClose, onChanged }: { base: string; id: string; onClose: () => void; onChanged: () => Promise<void> }) {
  const [p, setP] = useState<(Prospect & { place: Place }) | null>(null);
  const [notes, setNotes] = useState("");
  const [converting, setConverting] = useState(false);
  const [form, setForm] = useState({ fullName: "", companyName: "", phone: "", email: "", city: "", enquiryMessage: "" });
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<string | null>(null);
  useEffect(() => {
    api<Prospect & { place: Place }>(`${base}/prospects/${id}`).then((r) => {
      setP(r); setNotes(r.notes ?? "");
      setForm({ fullName: "", companyName: r.place.name, phone: r.place.internationalPhone ?? r.place.phone ?? "", email: "", city: r.place.city ?? "", enquiryMessage: "" });
    }).catch((e) => setError(e.message));
  }, [base, id]);

  async function saveNotes() {
    if (!p || notes === (p.notes ?? "")) return;
    try { await api(`${base}/prospects/${id}`, { method: "PATCH", body: JSON.stringify({ notes: notes || null }) }); setP({ ...p, notes }); await onChanged(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to save notes"); }
  }
  async function convert(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    const body = Object.fromEntries(Object.entries(form).filter(([, v]) => v.trim()));
    try { const r = await api<{ leadId: string }>(`${base}/prospects/${id}/convert`, { method: "POST", body: JSON.stringify(body) }); setDone(r.leadId); await onChanged(); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to create the lead"); } finally { setBusy(false); }
  }

  return <SidePanel title={p?.place.name ?? "Prospect"} onClose={onClose}><div className="side-panel-body">
    {error && <div className="error-box" role="alert">{error}</div>}
    {!p ? !error && <span className="skeleton" style={{ height: 14, width: "60%" }} /> : <>
      <dl className="lead-facts">
        <div><dt>Type</dt><dd>{p.place.category ?? "—"}{p.place.closed && <span className="badge grey" style={{ marginLeft: 8 }}>Closed</span>}</dd></div>
        <div><dt>Address</dt><dd>{p.place.address ?? "—"}</dd></div>
        <div><dt>Phone</dt><dd>{p.place.phone ? <a className="customer-link" href={`tel:${p.place.internationalPhone ?? p.place.phone}`}><Phone size={13} style={{ verticalAlign: -2 }} /> {p.place.phone}</a> : "—"}</dd></div>
        <div><dt>Website</dt><dd>{p.place.website ? <a className="customer-link" href={p.place.website} target="_blank" rel="noreferrer">{p.place.website.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}</a> : "None listed"}</dd></div>
        <div><dt>Rating</dt><dd>{p.place.rating !== null ? `${p.place.rating.toFixed(1)} from ${p.place.ratingCount ?? 0} reviews` : "—"}</dd></div>
        <div><dt>Status</dt><dd><span className={`badge ${STATUS[p.status][1]}`}>{STATUS[p.status][0]}</span></dd></div>
      </dl>
      {p.place.mapsUrl && <a className="toolbar-link" href={p.place.mapsUrl} target="_blank" rel="noreferrer">Open in Google Maps <ExternalLink size={13} /></a>}
      <div className="field"><label htmlFor="p-notes">Notes</label><textarea id="p-notes" rows={3} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} onBlur={() => void saveNotes()} placeholder="Who you spoke to, when to call back" /></div>

      {p.status === "CONVERTED" || done ? <div className="form-message success">This prospect is a lead. <Link className="customer-link" href="/leads">Open Leads</Link></div>
      : !converting ? <div className="form-actions"><button className="button" onClick={() => setConverting(true)}>Turn into a lead</button></div>
      : <form onSubmit={(e) => void convert(e)} style={{ display: "grid", gap: 12 }}>
        <div className="composer-step"><strong>New lead</strong><span className="muted">Check each detail with the business</span></div>
        <div className="field-row">
          <div className="field"><label htmlFor="c-person">Contact person</label><input id="c-person" required maxLength={180} value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} placeholder="Who you spoke to" /></div>
          <div className="field"><label htmlFor="c-company">Business</label><input id="c-company" maxLength={200} value={form.companyName} onChange={(e) => setForm({ ...form, companyName: e.target.value })} /></div>
        </div>
        <div className="field-row">
          <div className="field"><label htmlFor="c-phone">Phone</label><input id="c-phone" maxLength={32} value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></div>
          <div className="field"><label htmlFor="c-email">Email</label><input id="c-email" type="email" maxLength={320} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
        </div>
        <div className="field"><label htmlFor="c-city">City</label><input id="c-city" maxLength={100} value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} /></div>
        <div className="field"><label htmlFor="c-need">What they need</label><textarea id="c-need" rows={2} maxLength={2000} value={form.enquiryMessage} onChange={(e) => setForm({ ...form, enquiryMessage: e.target.value })} /></div>
        <label className="confirm-check"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I&apos;ve confirmed these details with the business</label>
        <div className="form-actions"><button className="button" disabled={busy || !confirmed || !(form.phone.trim() || form.email.trim())}>{busy ? "Creating…" : "Create lead"}</button><button type="button" className="button secondary" onClick={() => setConverting(false)}>Cancel</button></div>
      </form>}
      <Attribution />
    </>}
  </div></SidePanel>;
}
