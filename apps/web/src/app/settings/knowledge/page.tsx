"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Offer = { name: string; description: string; price: string };
type Faq = { question: string; answer: string };
type Knowledge = {
  displayName: string | null; about: string; customers: string; offers: Offer[]; faqs: Faq[]; proof: Array<{ text: string }>;
  tone: string; avoid: string; website: string | null; bookingLink: string | null; phone: string | null; version: number; updatedAt: string | null;
  suggested: { displayName: string; phone: string | null }; placeholders: string[];
};
type Form = Omit<Knowledge, "suggested" | "placeholders" | "version" | "updatedAt" | "displayName" | "website" | "bookingLink" | "phone"> & { displayName: string; website: string; bookingLink: string; phone: string };

const toForm = (k: Knowledge): Form => ({
  displayName: k.displayName ?? "", about: k.about, customers: k.customers, offers: k.offers, faqs: k.faqs, proof: k.proof, tone: k.tone, avoid: k.avoid,
  website: k.website ?? "", bookingLink: k.bookingLink ?? "", phone: k.phone ?? (k.version ? "" : k.suggested.phone ?? ""),
});

/** What the business tells ZyvaConnect about itself: used in message placeholders and AI drafts. */
export default function CompanyKnowledgePage() {
  const orgId = useOrganisationId();
  const [data, setData] = useState<Knowledge | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    const k = await api<Knowledge>(`/organisations/${orgId}/knowledge`);
    setData(k); setForm(toForm(k)); setDirty(false);
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : "Company knowledge could not be loaded")); }, [load]);

  const change = (patch: Partial<Form>) => { if (form) { setForm({ ...form, ...patch }); setDirty(true); setNotice(""); } };

  async function save(event: FormEvent) {
    event.preventDefault(); if (!form || !data || !orgId) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const body = { ...form, basedOn: data.version, offers: form.offers.filter((o) => o.name.trim()), faqs: form.faqs.filter((f) => f.question.trim() && f.answer.trim()), proof: form.proof.filter((p) => p.text.trim()) };
      const k = await api<Knowledge>(`/organisations/${orgId}/knowledge`, { method: "PUT", body: JSON.stringify(body) });
      setData(k); setForm(toForm(k)); setDirty(false); setNotice("Saved. Templates and AI drafts use it from now on.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save"); }
    finally { setSaving(false); }
  }

  const denied = /permission|not available|not enabled|switched off/i.test(error) && !data;
  return <AppShell section="Company knowledge">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Company knowledge</h1>
      <p className="subhead">Tell ZyvaConnect about your business once. Message templates use your links and phone number, and AI drafts use only what you write here.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{denied ? "Company knowledge isn't available for your workspace. Ask your workspace owner." : error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {!form && !error && <div className="panel" role="status">Loading…</div>}
    {form && data && <form onSubmit={save} className="knowledge">
      <section className="panel">
        <div className="panel-title">Your business</div>
        <div className="form-grid knowledge-grid">
          <div className="field"><label htmlFor="k-name">Name customers know you by</label><input id="k-name" maxLength={120} placeholder={data.suggested.displayName} value={form.displayName} onChange={(e) => change({ displayName: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-phone">Phone for customers</label><input id="k-phone" inputMode="tel" maxLength={20} value={form.phone} onChange={(e) => change({ phone: e.target.value })} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-about">What you do</label><textarea id="k-about" rows={4} maxLength={2000} placeholder="What you sell or provide, where, and what makes you different" value={form.about} onChange={(e) => change({ about: e.target.value })} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-customers">Who your customers are</label><textarea id="k-customers" rows={3} maxLength={1500} placeholder="The people or businesses you serve, and what they usually need" value={form.customers} onChange={(e) => change({ customers: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-web">Website</label><input id="k-web" type="url" maxLength={300} placeholder="https://" value={form.website} onChange={(e) => change({ website: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-book">Booking or enquiry link</label><input id="k-book" type="url" maxLength={300} placeholder="https://" value={form.bookingLink} onChange={(e) => change({ bookingLink: e.target.value })} /></div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">What you offer</div><div className="panel-description">Products, services or packages. Prices are optional, and AI drafts quote them only as you write them.</div></div>
          <button type="button" className="chip-button" disabled={form.offers.length >= 30} onClick={() => change({ offers: [...form.offers, { name: "", description: "", price: "" }] })}><Plus size={12} /> Add</button></div>
        {!form.offers.length && <p className="muted">Nothing yet.</p>}
        {form.offers.map((o, i) => <div className="knowledge-row" key={i}>
          <input aria-label="Name" placeholder="Name" maxLength={120} value={o.name} onChange={(e) => change({ offers: form.offers.map((x, j) => j === i ? { ...x, name: e.target.value } : x) })} />
          <input aria-label="Description" placeholder="Short description" maxLength={500} value={o.description} onChange={(e) => change({ offers: form.offers.map((x, j) => j === i ? { ...x, description: e.target.value } : x) })} />
          <input aria-label="Price" placeholder="Price (optional)" maxLength={60} value={o.price} onChange={(e) => change({ offers: form.offers.map((x, j) => j === i ? { ...x, price: e.target.value } : x) })} />
          <button type="button" className="chip-button" aria-label={`Remove ${o.name || "offer"}`} onClick={() => change({ offers: form.offers.filter((_, j) => j !== i) })}><Trash2 size={11} /></button>
        </div>)}
      </section>

      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Common questions</div><div className="panel-description">What customers often ask, with your answers.</div></div>
          <button type="button" className="chip-button" disabled={form.faqs.length >= 30} onClick={() => change({ faqs: [...form.faqs, { question: "", answer: "" }] })}><Plus size={12} /> Add</button></div>
        {!form.faqs.length && <p className="muted">Nothing yet.</p>}
        {form.faqs.map((f, i) => <div className="knowledge-row faq" key={i}>
          <input aria-label="Question" placeholder="Question" maxLength={300} value={f.question} onChange={(e) => change({ faqs: form.faqs.map((x, j) => j === i ? { ...x, question: e.target.value } : x) })} />
          <input aria-label="Answer" placeholder="Answer" maxLength={1000} value={f.answer} onChange={(e) => change({ faqs: form.faqs.map((x, j) => j === i ? { ...x, answer: e.target.value } : x) })} />
          <button type="button" className="chip-button" aria-label="Remove question" onClick={() => change({ faqs: form.faqs.filter((_, j) => j !== i) })}><Trash2 size={11} /></button>
        </div>)}
      </section>

      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Results and reviews</div><div className="panel-description">Facts you may quote, such as a customer review you have permission to use. Drafts never invent these.</div></div>
          <button type="button" className="chip-button" disabled={form.proof.length >= 20} onClick={() => change({ proof: [...form.proof, { text: "" }] })}><Plus size={12} /> Add</button></div>
        {!form.proof.length && <p className="muted">Nothing yet.</p>}
        {form.proof.map((p, i) => <div className="knowledge-row single" key={i}>
          <input aria-label="Result or review" maxLength={500} value={p.text} onChange={(e) => change({ proof: form.proof.map((x, j) => j === i ? { text: e.target.value } : x) })} />
          <button type="button" className="chip-button" aria-label="Remove" onClick={() => change({ proof: form.proof.filter((_, j) => j !== i) })}><Trash2 size={11} /></button>
        </div>)}
      </section>

      <section className="panel">
        <div className="panel-title">How you sound</div>
        <div className="form-grid knowledge-grid">
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-tone">Tone</label><input id="k-tone" maxLength={300} placeholder="e.g. Friendly and to the point" value={form.tone} onChange={(e) => change({ tone: e.target.value })} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-avoid">Never say</label><textarea id="k-avoid" rows={2} maxLength={1000} placeholder="Words, claims or topics to keep out of messages" value={form.avoid} onChange={(e) => change({ avoid: e.target.value })} /></div>
        </div>
        <p className="form-hint">In templates, use {data.placeholders.map((p) => `{{${p}}}`).join(", ")}. A template with {"{{booking_link}}"}, {"{{website}}"} or {"{{phone}}"} can be sent once that detail is filled in here.</p>
      </section>

      <div className="knowledge-save">
        <button className="button" disabled={saving || !dirty}>{saving ? "Saving…" : "Save"}</button>
        {dirty && <button type="button" className="button secondary" onClick={() => { setForm(toForm(data)); setDirty(false); }}>Discard changes</button>}
        {data.updatedAt && <span className="muted">Last saved {new Date(data.updatedAt).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}</span>}
      </div>
    </form>}
  </AppShell>;
}
