"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { Building2, Package, Plus, Quote, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { KnowledgeFiles } from "@/components/knowledge-files";
import { ProductList, StoryList, type Product, type Story } from "@/components/knowledge-items";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Faq = { question: string; answer: string };
type Company = {
  displayName: string | null; industry: string; companySize: string | null; linkedin: string | null; about: string; details: string; customers: string;
  faqs: Faq[]; tone: string; avoid: string; website: string | null; bookingLink: string | null; phone: string | null;
};
type Knowledge = {
  company: Company; products: Product[]; stories: Story[]; version: number; revision: number; updatedAt: string | null;
  published: { version: number; publishedAt: string } | null; unpublishedChanges: boolean;
  suggested: { displayName: string; phone: string | null; industry: string | null; companySize: string | null };
  placeholders: string[]; limits: { products: number; stories: number };
};
type Form = { [K in keyof Company]: K extends "faqs" ? Faq[] : string };

const SIZES = ["1-10", "11-50", "51-200", "201-500", "501-1000", "1000+"];
const TABS = [["company", "Company", Building2], ["products", "Products", Package], ["stories", "Customers & results", Quote]] as const;
type Tab = (typeof TABS)[number][0];

const toForm = (k: Knowledge): Form => {
  const c = k.company; const fresh = !k.version;
  return {
    displayName: c.displayName ?? "", industry: c.industry || (fresh ? k.suggested.industry ?? "" : ""), companySize: c.companySize ?? (fresh ? k.suggested.companySize ?? "" : ""),
    linkedin: c.linkedin ?? "", about: c.about, details: c.details, customers: c.customers, faqs: c.faqs, tone: c.tone, avoid: c.avoid,
    website: c.website ?? "", bookingLink: c.bookingLink ?? "", phone: c.phone ?? (fresh ? k.suggested.phone ?? "" : ""),
  };
};
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** What the business tells ZyvaConnect about itself, as a draft that is published for templates and AI drafts. */
export default function CompanyKnowledgePage() {
  const orgId = useOrganisationId();
  const [data, setData] = useState<Knowledge | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [tab, setTab] = useState<Tab>("company");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<"" | "save" | "publish">("");
  const [dirty, setDirty] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    const [k, access] = await Promise.all([
      api<Knowledge>(`/organisations/${orgId}/knowledge`),
      api<{ permissions: string[] }>(`/organisations/${orgId}/access`).catch(() => ({ permissions: [] as string[] })),
    ]);
    setData(k); setForm(toForm(k)); setDirty(false); setCanEdit(access.permissions.includes("settings.manage"));
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : "Company knowledge could not be loaded")); }, [load]);

  const change = (patch: Partial<Form>) => { if (form) { setForm({ ...form, ...patch }); setDirty(true); setNotice(""); } };
  /** A product or story was saved: take the new state, but keep unsaved edits to the company form. */
  const itemChanged = (k: Knowledge) => { setData(k); if (!dirty) setForm(toForm(k)); setNotice(""); setError(""); };

  async function save(event: FormEvent) {
    event.preventDefault(); if (!form || !data || !orgId) return;
    setBusy("save"); setError(""); setNotice("");
    try {
      const body = { ...form, basedOn: data.version, faqs: form.faqs.filter((f) => f.question.trim() && f.answer.trim()) };
      const k = await api<Knowledge>(`/organisations/${orgId}/knowledge`, { method: "PUT", body: JSON.stringify(body) });
      setData(k); setForm(toForm(k)); setDirty(false); setNotice("Saved to your draft. Publish it when you're ready for templates and AI drafts to use it.");
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save"); }
    finally { setBusy(""); }
  }

  async function publish() {
    if (!data || !orgId) return;
    setBusy("publish"); setError(""); setNotice("");
    try {
      const k = await api<Knowledge>(`/organisations/${orgId}/knowledge/publish`, { method: "POST", body: JSON.stringify({ basedOn: data.revision }) });
      setData(k); setForm(toForm(k)); setDirty(false); setNotice(`Published as version ${k.published?.version}. Templates and AI drafts use it from now on.`);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not publish"); }
    finally { setBusy(""); }
  }

  const denied = /permission|not available|not enabled|switched off/i.test(error) && !data;
  return <AppShell section="Company knowledge">
    <div className="page-head"><div><div className="eyebrow">Manage</div><h1>Company knowledge</h1>
      <p className="subhead">Tell ZyvaConnect about your business, what you offer and the results you get. Message templates and AI drafts use only what you publish here.</p></div></div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{denied ? "Company knowledge isn't available for your workspace. Ask your workspace owner." : error}</div>}
    {!data && !error && <div className="panel" role="status">Loading…</div>}
    {data && form && <>
      {orgId && <KnowledgeFiles orgId={orgId} canEdit={canEdit} />}
      <div className="knowledge-status" role="status">
        <div>
          {data.published ? <span className="badge green">Published · version {data.published.version}</span> : <span className="badge amber">Not published</span>}
          {data.unpublishedChanges && <span className="badge amber">Unpublished changes</span>}
          <span className="muted">{data.published ? `Published ${when(data.published.publishedAt)}` : "Templates and AI drafts can't use it until you publish."}</span>
        </div>
        {canEdit && <div className="knowledge-status-actions">
          {dirty && <span className="muted">Save the company details first</span>}
          <button type="button" className="button" disabled={busy !== "" || dirty || !data.unpublishedChanges} onClick={() => void publish()}>{busy === "publish" ? "Publishing…" : "Publish"}</button>
        </div>}
      </div>
      {notice && <div className="form-message success" role="status">{notice}</div>}
      {!canEdit && <p className="form-hint" style={{ marginBottom: 12 }}>You can read Company knowledge. Changing it needs the "Manage workspace settings" permission.</p>}

      <div className="tab-bar" role="tablist" aria-label="Company knowledge">
        {TABS.map(([key, label, Icon]) => <button key={key} id={`tab-${key}`} role="tab" aria-selected={tab === key} aria-controls={`panel-${key}`} className={tab === key ? "tab active" : "tab"} onClick={() => setTab(key)}>
          <Icon size={15} />{label}{key === "products" ? <span className="tab-count">{data.products.length}</span> : key === "stories" ? <span className="tab-count">{data.stories.length}</span> : null}
        </button>)}
      </div>

      <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} className="knowledge">
        {tab === "company" && <CompanyForm data={data} form={form} canEdit={canEdit} change={change} save={save} saving={busy === "save"} dirty={dirty} discard={() => { setForm(toForm(data)); setDirty(false); }} />}
        {tab === "products" && orgId && <ProductList<Knowledge> orgId={orgId} items={data.products} limit={data.limits.products} canEdit={canEdit} onChanged={itemChanged} />}
        {tab === "stories" && orgId && <StoryList<Knowledge> orgId={orgId} items={data.stories} limit={data.limits.stories} canEdit={canEdit} onChanged={itemChanged} />}
      </div>
    </>}
  </AppShell>;
}

function CompanyForm({ data, form, canEdit, change, save, saving, dirty, discard }: {
  data: Knowledge; form: Form; canEdit: boolean; change: (patch: Partial<Form>) => void; save: (e: FormEvent) => void; saving: boolean; dirty: boolean; discard: () => void;
}) {
  return <form onSubmit={save} className="knowledge">
    <fieldset disabled={!canEdit} className="knowledge-fields">
      <section className="panel">
        <div className="panel-title">Your company</div>
        <div className="form-grid knowledge-grid">
          <div className="field"><label htmlFor="k-name">Company name</label><input id="k-name" maxLength={120} placeholder={data.suggested.displayName} value={form.displayName} onChange={(e) => change({ displayName: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-industry">Industry</label><input id="k-industry" maxLength={120} placeholder="e.g. Interior design" value={form.industry} onChange={(e) => change({ industry: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-size">Company size</label>
            <select id="k-size" className="select-control" value={form.companySize} onChange={(e) => change({ companySize: e.target.value })}>
              <option value="">Not set</option>{SIZES.map((s) => <option key={s} value={s}>{s} people</option>)}
            </select></div>
          <div className="field"><label htmlFor="k-phone">Phone for customers</label><input id="k-phone" inputMode="tel" maxLength={20} value={form.phone} onChange={(e) => change({ phone: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-web">Website</label><input id="k-web" type="url" maxLength={300} placeholder="https://" value={form.website} onChange={(e) => change({ website: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-linkedin">LinkedIn page</label><input id="k-linkedin" type="url" maxLength={300} placeholder="https://www.linkedin.com/company/…" value={form.linkedin} onChange={(e) => change({ linkedin: e.target.value })} /></div>
          <div className="field"><label htmlFor="k-book">Booking or enquiry link</label><input id="k-book" type="url" maxLength={300} placeholder="https://" value={form.bookingLink} onChange={(e) => change({ bookingLink: e.target.value })} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-about">Description</label><textarea id="k-about" rows={4} maxLength={2000} placeholder="What you sell or provide, where, and what makes you different" value={form.about} onChange={(e) => change({ about: e.target.value })} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-customers">Who your customers are</label><textarea id="k-customers" rows={3} maxLength={1500} placeholder="The people or businesses you serve, and what they usually need" value={form.customers} onChange={(e) => change({ customers: e.target.value })} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-details">Company information</label><textarea id="k-details" rows={4} maxLength={4000} placeholder="Anything else worth knowing: history, locations, opening hours, policies" value={form.details} onChange={(e) => change({ details: e.target.value })} /></div>
        </div>
      </section>

      <section className="panel">
        <div className="panel-heading"><div><div className="panel-title">Common questions</div><div className="panel-description">What customers often ask, with your answers.</div></div>
          {canEdit && <button type="button" className="chip-button" disabled={form.faqs.length >= 30} onClick={() => change({ faqs: [...form.faqs, { question: "", answer: "" }] })}><Plus size={12} /> Add</button>}</div>
        {!form.faqs.length && <p className="muted">Nothing yet.</p>}
        {form.faqs.map((f, i) => <div className="knowledge-row faq" key={i}>
          <input aria-label="Question" placeholder="Question" maxLength={300} value={f.question} onChange={(e) => change({ faqs: form.faqs.map((x, j) => j === i ? { ...x, question: e.target.value } : x) })} />
          <input aria-label="Answer" placeholder="Answer" maxLength={1000} value={f.answer} onChange={(e) => change({ faqs: form.faqs.map((x, j) => j === i ? { ...x, answer: e.target.value } : x) })} />
          {canEdit && <button type="button" className="chip-button" aria-label="Remove question" onClick={() => change({ faqs: form.faqs.filter((_, j) => j !== i) })}><Trash2 size={11} /></button>}
        </div>)}
      </section>

      <section className="panel">
        <div className="panel-title">How you sound</div>
        <div className="form-grid knowledge-grid">
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-tone">Tone</label><input id="k-tone" maxLength={300} placeholder="e.g. Friendly and to the point" value={form.tone} onChange={(e) => change({ tone: e.target.value })} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label htmlFor="k-avoid">Never say</label><textarea id="k-avoid" rows={2} maxLength={1000} placeholder="Words, claims or topics to keep out of messages" value={form.avoid} onChange={(e) => change({ avoid: e.target.value })} /></div>
        </div>
        <p className="form-hint">In templates, use {data.placeholders.map((p) => `{{${p}}}`).join(", ")}; {"{{business_name}}"} is your company name. A template with {"{{booking_link}}"}, {"{{website}}"} or {"{{phone}}"} can be sent once that detail is published here.</p>
      </section>
    </fieldset>

    {canEdit && <div className="knowledge-save">
      <button className="button" disabled={saving || !dirty}>{saving ? "Saving…" : "Save draft"}</button>
      {dirty && <button type="button" className="button secondary" onClick={discard}>Discard changes</button>}
      {data.updatedAt && <span className="muted">Last change {when(data.updatedAt)}</span>}
    </div>}
  </form>;
}
