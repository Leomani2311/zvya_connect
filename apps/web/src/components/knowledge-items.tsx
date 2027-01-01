"use client";

// Company knowledge: the Products and Customers & results tabs. Each item opens in a side panel and
// is saved on its own (with its version, so two people cannot overwrite each other's edit).
import { FormEvent, useEffect, useRef, useState } from "react";
import { Plus, Quote, Package, X } from "lucide-react";
import { api } from "@/lib/api";

export type Product = { id: string; name: string; description: string; price: string; valueProposition: string; painPoints: string[]; features: string[]; version: number; updatedAt: string };
export type StoryKind = "CASE_STUDY" | "TESTIMONIAL" | "RESULT";
export type Story = { id: string; kind: StoryKind; title: string; customer: string; story: string; outcomes: string[]; version: number; updatedAt: string };

export const STORY_KINDS: Record<StoryKind, string> = { CASE_STUDY: "Case study", TESTIMONIAL: "Testimonial", RESULT: "Result" };

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

type ListProps<T, V> = { orgId: string; items: T[]; limit: number; canEdit: boolean; onChanged: (view: V) => void };

/** A right-hand panel (full screen on phones) built on <dialog>: focus stays inside, Esc closes it. */
export function SidePanel({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  // No close() on cleanup: it fires onClose, and React runs effects twice in development. Removing
  // the element takes the dialog out of the top layer anyway.
  useEffect(() => { const d = ref.current; if (d && !d.open) d.showModal(); }, []);
  return <dialog ref={ref} className="side-panel" aria-labelledby="side-panel-title" onClose={onClose} onClick={(e) => { if (e.target === ref.current) onClose(); }}>
    <div className="side-panel-head"><h2 id="side-panel-title">{title}</h2><button type="button" className="icon-button" aria-label="Close" onClick={onClose}><X size={16} /></button></div>
    {children}
  </dialog>;
}

function useItemSave<V>(onChanged: (view: V) => void, close: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function run(request: () => Promise<V>) {
    setBusy(true); setError("");
    try { onChanged(await request()); close(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not save"); }
    finally { setBusy(false); }
  }
  return { busy, error, run };
}

// ---------- Products ----------

export function ProductList<V>({ orgId, items, limit, canEdit, onChanged }: ListProps<Product, V>) {
  const [open, setOpen] = useState<Product | "new" | null>(null);
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Products and services</div><div className="panel-description">What you sell, the problems it solves and why customers choose it. Prices are optional, and AI quotes them only as you write them.</div></div>
      {canEdit && <button type="button" className="chip-button" disabled={items.length >= limit} title={items.length >= limit ? `Up to ${limit}` : undefined} onClick={() => setOpen("new")}><Plus size={12} /> Add product</button>}</div>
    {!items.length && <div className="knowledge-empty"><Package size={18} aria-hidden /><p>No products yet. Add what you offer, so templates and AI drafts can describe it accurately.</p></div>}
    <ul className="knowledge-cards">{items.map((p) => <li key={p.id}>
      <button type="button" className="knowledge-card" onClick={() => setOpen(p)} aria-label={`${canEdit ? "Edit" : "View"} ${p.name}`}>
        <span className="knowledge-card-top"><strong>{p.name}</strong>{p.price && <span className="badge">{p.price}</span>}</span>
        {(p.valueProposition || p.description) && <span className="knowledge-card-text">{p.valueProposition || p.description}</span>}
        <span className="knowledge-card-meta">{count(p.painPoints.length, "pain point")} · {count(p.features.length, "feature")}</span>
      </button>
    </li>)}</ul>
    {items.length >= limit && <p className="form-hint">You have the most products a workspace can keep ({limit}).</p>}
    {open && <ProductPanel orgId={orgId} product={open === "new" ? null : open} canEdit={canEdit} onChanged={onChanged} onClose={() => setOpen(null)} />}
  </section>;
}

function ProductPanel<V>({ orgId, product, canEdit, onChanged, onClose }: { orgId: string; product: Product | null; canEdit: boolean; onChanged: (view: V) => void; onClose: () => void }) {
  const [form, setForm] = useState({
    name: product?.name ?? "", price: product?.price ?? "", description: product?.description ?? "", valueProposition: product?.valueProposition ?? "",
    painPoints: product?.painPoints.join("\n") ?? "", features: product?.features.join("\n") ?? "",
  });
  const { busy, error, run } = useItemSave(onChanged, onClose);
  const base = `/organisations/${orgId}/knowledge/products`;
  function save(event: FormEvent) {
    event.preventDefault();
    const body = { name: form.name, price: form.price, description: form.description, valueProposition: form.valueProposition, painPoints: lines(form.painPoints), features: lines(form.features) };
    void run(() => product
      ? api<V>(`${base}/${product.id}`, { method: "PATCH", body: JSON.stringify({ ...body, basedOn: product.version }) })
      : api<V>(base, { method: "POST", body: JSON.stringify(body) }));
  }
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch });
  return <SidePanel title={product ? (canEdit ? "Edit product" : product.name) : "Add product"} onClose={onClose}>
    <form onSubmit={save} className="side-panel-body">
      <fieldset disabled={!canEdit || busy} className="side-panel-fields">
        <div className="field"><label htmlFor="p-name">Name</label><input id="p-name" required minLength={2} maxLength={120} value={form.name} onChange={(e) => set({ name: e.target.value })} autoFocus={!product} /></div>
        <div className="field"><label htmlFor="p-price">Price <span className="muted">(optional)</span></label><input id="p-price" maxLength={60} placeholder="e.g. From ₹2,000 a month" value={form.price} onChange={(e) => set({ price: e.target.value })} /></div>
        <div className="field"><label htmlFor="p-desc">Description</label><textarea id="p-desc" rows={3} maxLength={1000} placeholder="What it is and who it's for" value={form.description} onChange={(e) => set({ description: e.target.value })} /></div>
        <div className="field"><label htmlFor="p-value">Value proposition</label><textarea id="p-value" rows={2} maxLength={500} placeholder="Why customers choose it, in one or two sentences" value={form.valueProposition} onChange={(e) => set({ valueProposition: e.target.value })} /></div>
        <div className="field"><label htmlFor="p-pains">Customer pain points</label><textarea id="p-pains" rows={4} placeholder={"One per line, up to 10\ne.g. No time to chase enquiries"} value={form.painPoints} onChange={(e) => set({ painPoints: e.target.value })} aria-describedby="p-pains-hint" /><small id="p-pains-hint" className="form-hint">{lines(form.painPoints).length} of 10</small></div>
        <div className="field"><label htmlFor="p-features">Key features</label><textarea id="p-features" rows={4} placeholder={"One per line, up to 15"} value={form.features} onChange={(e) => set({ features: e.target.value })} aria-describedby="p-features-hint" /><small id="p-features-hint" className="form-hint">{lines(form.features).length} of 15</small></div>
      </fieldset>
      {error && <div className="error-box" role="alert">{error}</div>}
      {canEdit && <div className="side-panel-actions">
        <button className="button" disabled={busy}>{busy ? "Saving…" : product ? "Save product" : "Add product"}</button>
        <button type="button" className="button secondary" onClick={onClose}>Cancel</button>
        {product && <button type="button" className="chip-button danger side-panel-delete" disabled={busy} onClick={() => { if (confirm(`Remove ${product.name} from your company knowledge?`)) void run(() => api<V>(`${base}/${product.id}`, { method: "DELETE" })); }}>Remove</button>}
      </div>}
      <p className="form-hint">Changes are saved to your draft. Templates and AI use them once you publish.</p>
    </form>
  </SidePanel>;
}

// ---------- Customers & results ----------

export function StoryList<V>({ orgId, items, limit, canEdit, onChanged }: ListProps<Story, V>) {
  const [open, setOpen] = useState<Story | "new" | null>(null);
  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Customer stories and results</div><div className="panel-description">Case studies, testimonials and measurable results. Add only what you have permission to share: AI quotes them as written and never invents them.</div></div>
      {canEdit && <button type="button" className="chip-button" disabled={items.length >= limit} onClick={() => setOpen("new")}><Plus size={12} /> Add story</button>}</div>
    {!items.length && <div className="knowledge-empty"><Quote size={18} aria-hidden /><p>No stories yet. A short result, such as "No-shows down 30% in three months", makes messages more convincing.</p></div>}
    <ul className="knowledge-cards">{items.map((s) => <li key={s.id}>
      <button type="button" className="knowledge-card" onClick={() => setOpen(s)} aria-label={`${canEdit ? "Edit" : "View"} ${s.title || STORY_KINDS[s.kind]}`}>
        <span className="knowledge-card-top"><strong>{s.title || s.customer || STORY_KINDS[s.kind]}</strong><span className="badge blue">{STORY_KINDS[s.kind]}</span></span>
        <span className="knowledge-card-text">{s.story}</span>
        {s.outcomes.length > 0 && <span className="knowledge-card-meta">{s.outcomes[0]}{s.outcomes.length > 1 ? ` · ${s.outcomes.length - 1} more` : ""}</span>}
      </button>
    </li>)}</ul>
    {open && <StoryPanel orgId={orgId} story={open === "new" ? null : open} canEdit={canEdit} onChanged={onChanged} onClose={() => setOpen(null)} />}
  </section>;
}

function StoryPanel<V>({ orgId, story, canEdit, onChanged, onClose }: { orgId: string; story: Story | null; canEdit: boolean; onChanged: (view: V) => void; onClose: () => void }) {
  const [form, setForm] = useState({ kind: story?.kind ?? "CASE_STUDY" as StoryKind, title: story?.title ?? "", customer: story?.customer ?? "", story: story?.story ?? "", outcomes: story?.outcomes.join("\n") ?? "" });
  const { busy, error, run } = useItemSave(onChanged, onClose);
  const base = `/organisations/${orgId}/knowledge/stories`;
  function save(event: FormEvent) {
    event.preventDefault();
    const body = { kind: form.kind, title: form.title, customer: form.customer, story: form.story, outcomes: lines(form.outcomes) };
    void run(() => story
      ? api<V>(`${base}/${story.id}`, { method: "PATCH", body: JSON.stringify({ ...body, basedOn: story.version }) })
      : api<V>(base, { method: "POST", body: JSON.stringify(body) }));
  }
  const set = (patch: Partial<typeof form>) => setForm({ ...form, ...patch });
  const storyLabel = form.kind === "TESTIMONIAL" ? "Quote" : form.kind === "RESULT" ? "Result" : "Story";
  return <SidePanel title={story ? (canEdit ? "Edit story" : story.title || STORY_KINDS[story.kind]) : "Add story"} onClose={onClose}>
    <form onSubmit={save} className="side-panel-body">
      <fieldset disabled={!canEdit || busy} className="side-panel-fields">
        <div className="field"><label htmlFor="s-kind">Type</label>
          <select id="s-kind" className="select-control" value={form.kind} onChange={(e) => set({ kind: e.target.value as StoryKind })}>{Object.entries(STORY_KINDS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}</select></div>
        <div className="field"><label htmlFor="s-title">Title <span className="muted">(optional)</span></label><input id="s-title" maxLength={120} placeholder="e.g. A clinic fills its evening slots" value={form.title} onChange={(e) => set({ title: e.target.value })} /></div>
        <div className="field"><label htmlFor="s-customer">Customer <span className="muted">(optional)</span></label><input id="s-customer" maxLength={120} placeholder="As you may name them, e.g. A Pune design studio" value={form.customer} onChange={(e) => set({ customer: e.target.value })} /></div>
        <div className="field"><label htmlFor="s-story">{storyLabel}</label><textarea id="s-story" required minLength={3} rows={5} maxLength={2000} value={form.story} onChange={(e) => set({ story: e.target.value })} /></div>
        <div className="field"><label htmlFor="s-outcomes">Measurable outcomes</label><textarea id="s-outcomes" rows={3} placeholder={"One per line, up to 10\ne.g. 40% more repeat bookings"} value={form.outcomes} onChange={(e) => set({ outcomes: e.target.value })} /></div>
      </fieldset>
      {error && <div className="error-box" role="alert">{error}</div>}
      {canEdit && <div className="side-panel-actions">
        <button className="button" disabled={busy}>{busy ? "Saving…" : story ? "Save story" : "Add story"}</button>
        <button type="button" className="button secondary" onClick={onClose}>Cancel</button>
        {story && <button type="button" className="chip-button danger side-panel-delete" disabled={busy} onClick={() => { if (confirm("Remove this story from your company knowledge?")) void run(() => api<V>(`${base}/${story.id}`, { method: "DELETE" })); }}>Remove</button>}
      </div>}
      <p className="form-hint">Changes are saved to your draft. Templates and AI use them once you publish.</p>
    </form>
  </SidePanel>;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
