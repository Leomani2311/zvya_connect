"use client";

import { FormEvent, Fragment, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Bold, Copy, Italic, Link2, List, Sparkles, Trash2 } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import {
  bulletLines, CHANNELS, editable, isSendable, STAGES, templateState, VariableIcon, VARIABLES, wrapSelection,
  type Preview, type Template, type TemplateChannel, type TemplateContent, type TemplateStage,
} from "@/lib/templates";
import { useOrganisationId } from "@/lib/use-organisation";

const NEW: TemplateContent = { name: "", channel: "WHATSAPP", purpose: "MARKETING", stage: "INTRODUCTION", subject: "", body: "Hi {{first_name}}, ", richText: false, aiInstructions: "", productId: null, providerTemplate: "", language: "en" };
type Draft = { name: string; subject: string | null; body: string; notes: string[] };
type CustomerHit = { id: string; fullName: string; email: string | null; phone: string | null };

/** The template editor: content on the left, a live preview for a sample or real customer on the right. */
export default function TemplateEditorPage() {
  const orgId = useOrganisationId();
  const router = useRouter();
  // Static export: one page for every template, with the id in the query string.
  const [id, setId] = useState<string | null>(null);
  useEffect(() => setId(new URLSearchParams(window.location.search).get("id") ?? ""), []);
  const [tpl, setTpl] = useState<Template | null>(null);
  const [form, setForm] = useState<TemplateContent>(NEW);
  const [dirty, setDirty] = useState(false);
  const [canEdit, setCanEdit] = useState(false);
  const [products, setProducts] = useState<Array<{ id: string; name: string }>>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [aiOpen, setAiOpen] = useState(false);
  const [goal, setGoal] = useState("");
  const [notes, setNotes] = useState<string[]>([]);
  const [aiUsed, setAiUsed] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const lastField = useRef<"body" | "subject">("body");
  const base = `/organisations/${orgId}/messaging/templates`;

  const load = useCallback(async () => {
    if (!orgId || id === null) return;
    const [t, access, knowledge] = await Promise.all([
      id ? api<Template>(`${base}/${id}`) : Promise.resolve(null),
      api<{ permissions: string[] }>(`/organisations/${orgId}/access`).catch(() => ({ permissions: [] as string[] })),
      api<{ products: Array<{ id: string; name: string }> }>(`/organisations/${orgId}/knowledge`).catch(() => ({ products: [] })),
    ]);
    setTpl(t); setForm(t ? editable(t) : NEW); setDirty(false);
    setCanEdit(access.permissions.includes("campaigns.manage"));
    setProducts(knowledge.products.map((p) => ({ id: p.id, name: p.name })));
  }, [orgId, id, base]);
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : "The template could not be loaded")); }, [load]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const change = (patch: Partial<TemplateContent>) => { setForm((f) => ({ ...f, ...patch })); setDirty(true); setNotice(""); };
  const locked = tpl?.status === "PUBLISHED";
  const sendable = isSendable(form.channel);
  const payload = () => ({
    ...form, subject: form.channel === "EMAIL" ? form.subject || null : null, richText: form.channel === "EMAIL" && form.richText,
    providerTemplate: sendable && form.channel !== "EMAIL" ? form.providerTemplate || null : null,
  });

  async function save(): Promise<Template | null> {
    setError(""); setNotice(""); setBusy("save");
    try {
      const saved = tpl
        ? await api<Template>(`${base}/${tpl.id}`, { method: "PUT", body: JSON.stringify({ ...payload(), basedOn: tpl.revision }) })
        : await api<Template>(base, { method: "POST", body: JSON.stringify({ ...payload(), publish: false, aiDrafted: aiUsed }) });
      setTpl(saved); setForm(editable(saved)); setDirty(false);
      if (!tpl) { setId(saved.id); router.replace(`/settings/templates/edit?id=${saved.id}`); }
      setNotice(saved.status === "PUBLISHED" ? "Saved. Customers get the published version until you publish these changes." : "Draft saved. Publish it to send it or use it in a campaign.");
      return saved;
    } catch (e) { setError(e instanceof Error ? e.message : "Could not save"); return null; }
    finally { setBusy(""); }
  }
  async function publish() {
    const current = dirty || !tpl ? await save() : tpl;
    if (!current) return;
    setBusy("publish"); setError("");
    try {
      const t = await api<Template>(`${base}/${current.id}/publish`, { method: "POST", body: JSON.stringify({ basedOn: current.revision }) });
      setTpl(t); setForm(editable(t)); setDirty(false); setNotice(`Published as version ${t.publishedVersion}.`);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not publish"); }
    finally { setBusy(""); }
  }
  async function act(label: string, request: () => Promise<Template | void>, ok: string) {
    setBusy(label); setError(""); setNotice("");
    try { const t = await request(); if (t) { setTpl(t); setForm(editable(t)); setDirty(false); } setNotice(ok); }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
    finally { setBusy(""); }
  }
  async function draftWithAi(e: FormEvent) {
    e.preventDefault(); setBusy("ai"); setError(""); setNotes([]);
    try {
      const d = await api<Draft>(`${base}/draft`, { method: "POST", body: JSON.stringify({ channel: form.channel, purpose: form.purpose, goal, stage: form.stage, instructions: form.aiInstructions || undefined, productId: form.productId }) });
      change({ name: form.name || d.name, subject: d.subject ?? form.subject, body: d.body }); setNotes(d.notes); setAiUsed(true); setAiOpen(false);
      setNotice("Draft written into the editor. Read it through, then save.");
    } catch (err) { setError(err instanceof Error ? err.message : "The draft failed"); }
    finally { setBusy(""); }
  }

  /** Applies a toolbar edit to the body or subject and puts the cursor back. */
  function edit(field: "body" | "subject", apply: (el: HTMLTextAreaElement | HTMLInputElement) => { value: string; selStart: number; selEnd: number }) {
    const el = field === "body" ? bodyRef.current : subjectRef.current;
    if (!el) return;
    const r = apply(el);
    change(field === "body" ? { body: r.value } : { subject: r.value });
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(r.selStart, r.selEnd); });
  }
  const insertVariable = (key: string) => edit(form.channel === "EMAIL" ? lastField.current : "body", (el) => {
    const r = wrapSelection(el, `{{${key}}}`); return { ...r, selStart: r.selEnd, selEnd: r.selEnd };
  });
  const bold = form.channel === "EMAIL" ? "**" : "*";
  const formatting = form.channel === "WHATSAPP" || (form.channel === "EMAIL" && form.richText);

  if (id === null || (id && !tpl && !error)) return <AppShell section="Templates"><div className="panel" role="status">Loading…</div></AppShell>;
  const state = tpl ? templateState(tpl) : { label: "New", tone: "amber" as const };
  return <AppShell section="Templates">
    <div className="tpl-editor-head">
      <Link href="/settings/templates" className="text-link"><ArrowLeft size={14} /> Templates</Link>
      <div className="tpl-editor-title">
        <input aria-label="Template name" className="tpl-name" maxLength={120} placeholder="Template name" value={form.name} disabled={!canEdit} onChange={(e) => change({ name: e.target.value })} />
        <span className={`badge ${state.tone}`}>{state.label}</span>{dirty && <span className="badge amber">Not saved</span>}
      </div>
      {canEdit && <div className="tpl-editor-actions">
        {tpl && <button type="button" className="chip-button" disabled={!!busy} onClick={() => void act("dup", async () => { const c = await api<Template>(`${base}/${tpl.id}/duplicate`, { method: "POST" }); router.push(`/settings/templates/edit?id=${c.id}`); setId(c.id); return c; }, "Duplicated: you're editing the copy")}><Copy size={12} /> Duplicate</button>}
        {tpl && <button type="button" className="chip-button danger" disabled={!!busy} onClick={() => { if (confirm(`Delete "${form.name}"? Messages already sent keep their text.`)) void act("del", async () => { await api(`${base}/${tpl.id}`, { method: "DELETE" }); router.push("/settings/templates"); }, "Deleted"); }}><Trash2 size={12} /> Delete</button>}
        {tpl?.draft && !dirty && <button type="button" className="button secondary" disabled={!!busy} onClick={() => void act("discard", () => api<Template>(`${base}/${tpl.id}/discard`, { method: "POST", body: JSON.stringify({ basedOn: tpl.revision }) }), "Back to the published version")}>Discard changes</button>}
        <button type="button" className="button secondary" disabled={!!busy || !dirty || !form.name.trim()} onClick={() => void save()}>{busy === "save" ? "Saving…" : "Save draft"}</button>
        <button type="button" className="button" disabled={!!busy || !form.name.trim() || (tpl?.status === "PUBLISHED" && !tpl.draft && !dirty)} onClick={() => void publish()}>{busy === "publish" ? "Publishing…" : "Publish"}</button>
      </div>}
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {!canEdit && <p className="form-hint" style={{ marginBottom: 12 }}>You can read and preview templates. Changing them needs the "Run campaigns" permission.</p>}

    <div className="tpl-editor">
      <fieldset className="tpl-editor-form" disabled={!canEdit}>
        <section className="panel">
          <div className="tpl-label" id="ch-label">Channel</div>
          <div className="seg" role="radiogroup" aria-labelledby="ch-label">
            {(Object.keys(CHANNELS) as TemplateChannel[]).map((c) => { const Icon = CHANNELS[c].icon; const off = locked && c !== form.channel;
              return <button type="button" key={c} role="radio" aria-checked={form.channel === c} disabled={off} title={off ? "A published template keeps its channel: duplicate it to use another" : undefined}
                className={form.channel === c ? "seg-item active" : "seg-item"} onClick={() => change({ channel: c, richText: c === "EMAIL" ? form.richText : false })}><Icon size={14} />{CHANNELS[c].label}</button>; })}
          </div>
          <p className="form-hint">{CHANNELS[form.channel].hint}</p>

          <div className="tpl-label" id="stage-label">Stage</div>
          <div className="pill-group" role="radiogroup" aria-labelledby="stage-label">
            {(Object.keys(STAGES) as TemplateStage[]).map((s) => <button type="button" key={s} role="radio" aria-checked={form.stage === s} className={form.stage === s ? "pill active" : "pill"} onClick={() => change({ stage: form.stage === s ? null : s })}>{STAGES[s]}</button>)}
          </div>

          <div className="form-grid tpl-grid">
            <div className="field"><label htmlFor="t-purpose">Purpose</label><select id="t-purpose" className="select-control" value={form.purpose} onChange={(e) => change({ purpose: e.target.value as TemplateContent["purpose"] })}>
              <option value="MARKETING">Marketing{sendable ? " (needs opt-in)" : ""}</option><option value="SERVICE">Service, e.g. reminders</option></select></div>
            <div className="field"><label htmlFor="t-product">Product <span className="muted">(for {"{{product_name}}"})</span></label><select id="t-product" className="select-control" value={form.productId ?? ""} onChange={(e) => change({ productId: e.target.value || null })}>
              <option value="">None</option>{products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              {form.productId && !products.some((p) => p.id === form.productId) && <option value={form.productId}>A removed product</option>}</select></div>
            {sendable && form.channel !== "EMAIL" && <>
              <div className="field"><label htmlFor="t-provider">{form.channel === "WHATSAPP" ? "Approved WhatsApp template name" : "MSG91 / DLT template ID"}</label><input id="t-provider" maxLength={120} value={form.providerTemplate ?? ""} onChange={(e) => change({ providerTemplate: e.target.value })} /></div>
              <div className="field"><label htmlFor="t-lang">Language code</label><input id="t-lang" maxLength={10} value={form.language} onChange={(e) => change({ language: e.target.value })} /></div>
            </>}
          </div>
        </section>

        <section className="panel">
          {form.channel === "EMAIL" && <div className="field"><label htmlFor="t-subject">Subject</label><input id="t-subject" ref={subjectRef} maxLength={200} value={form.subject ?? ""} onFocus={() => { lastField.current = "subject"; }} onChange={(e) => change({ subject: e.target.value })} /></div>}
          <div className="tpl-label">{form.channel === "CALL" ? "Script" : "Message"}</div>
          <div className="tpl-compose">
            <div className="tpl-tools" role="toolbar" aria-label="Formatting and placeholders">
              {form.channel === "EMAIL" && <label className="tpl-toggle"><input type="checkbox" checked={form.richText} onChange={(e) => change({ richText: e.target.checked })} /> Formatting</label>}
              {formatting && <>
                <button type="button" className="tool" aria-label="Bold" title="Bold" onClick={() => edit("body", (el) => wrapSelection(el, bold, bold, "bold text"))}><Bold size={14} /></button>
                <button type="button" className="tool" aria-label="Italic" title="Italic" onClick={() => edit("body", (el) => wrapSelection(el, "_", "_", "italic text"))}><Italic size={14} /></button>
                {form.channel === "EMAIL" && <>
                  <button type="button" className="tool" aria-label="Link" title="Link" onClick={() => edit("body", (el) => wrapSelection(el, "[", "](https://)", "link text"))}><Link2 size={14} /></button>
                  <button type="button" className="tool" aria-label="Bulleted list" title="Bulleted list" onClick={() => edit("body", (el) => bulletLines(el as HTMLTextAreaElement))}><List size={14} /></button>
                </>}
                <span className="tool-sep" aria-hidden />
              </>}
              <details className="var-menu">
                <summary className="tool wide"><VariableIcon size={14} /> Insert variable</summary>
                <div className="var-menu-list">{(["Customer", "Your business"] as const).map((group) => <Fragment key={group}>
                  <div className="var-menu-group">{group}</div>
                  {VARIABLES.filter((v) => v.from === group).map((v) => <button type="button" key={v.key} onClick={(e) => { insertVariable(v.key); (e.currentTarget.closest("details") as HTMLDetailsElement).open = false; }}>
                    <span>{v.label}</span><code>{`{{${v.key}}}`}</code></button>)}
                </Fragment>)}</div>
              </details>
            </div>
            <textarea ref={bodyRef} aria-label={form.channel === "CALL" ? "Script" : "Message"} className="tpl-body" rows={form.channel === "CALL" ? 14 : 9} maxLength={4000} value={form.body}
              onFocus={() => { lastField.current = "body"; }} onChange={(e) => change({ body: e.target.value })} />
            <div className="tpl-count"><span>{form.body.length} characters{form.channel === "SMS" ? ` · about ${Math.max(1, Math.ceil(form.body.length / 160))} SMS` : ""}</span>
              {form.channel === "LINKEDIN" && form.body.length > 300 && <span>Too long for a connection note (300)</span>}</div>
          </div>
          {notes.length > 0 && <ul className="draft-notes">{notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        </section>

        <section className="panel">
          <div className="panel-heading"><div><div className="panel-title">AI instructions</div><div className="panel-description">How AI should write or adapt this template: tone, length, what to mention or avoid.</div></div></div>
          <textarea aria-label="AI instructions" className="tpl-ai" rows={3} maxLength={1000} placeholder="e.g. Keep it under 60 words, mention the free consultation, no discounts" value={form.aiInstructions} onChange={(e) => change({ aiInstructions: e.target.value })} />
          {!aiOpen ? <button type="button" className="chip-button" onClick={() => setAiOpen(true)}><Sparkles size={12} /> Draft with AI</button>
            : <form className="tpl-ai-ask" onSubmit={draftWithAi}>
              <input aria-label="What is the message for?" required minLength={5} maxLength={300} placeholder="What is it for? e.g. Follow up after a first enquiry" value={goal} onChange={(e) => setGoal(e.target.value)} />
              <button className="button" disabled={busy === "ai"}>{busy === "ai" ? "Writing…" : "Draft"}</button>
              <button type="button" className="button secondary" onClick={() => setAiOpen(false)}>Cancel</button>
            </form>}
          <p className="form-hint">AI writes only from your published <Link className="customer-link" href="/settings/knowledge">Company knowledge</Link>, your instructions and the stage. No customer details are sent, and the draft replaces the message only after you ask for it.</p>
        </section>
      </fieldset>

      <PreviewPanel orgId={orgId} form={form} />
    </div>
  </AppShell>;
}

/** The live preview: rendered on the server exactly as it would be sent, for a sample or a real customer. */
function PreviewPanel({ orgId, form }: { orgId: string; form: TemplateContent }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [customer, setCustomer] = useState<CustomerHit | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<CustomerHit[]>([]);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!orgId) return;
    const timer = setTimeout(() => {
      api<Preview>(`/organisations/${orgId}/messaging/templates/preview`, { method: "POST", body: JSON.stringify({
        channel: form.channel, subject: form.channel === "EMAIL" ? form.subject : null, body: form.body || " ", richText: form.channel === "EMAIL" && form.richText, productId: form.productId, ...(customer ? { customerId: customer.id } : {}),
      }) }).then((p) => { setPreview(p); setError(""); }).catch((e) => setError(e instanceof Error ? e.message : "No preview"));
    }, 300);
    return () => clearTimeout(timer);
  }, [orgId, form.channel, form.subject, form.body, form.richText, form.productId, customer]);

  useEffect(() => {
    if (!orgId || query.trim().length < 2) { setHits([]); return; }
    const timer = setTimeout(() => {
      api<{ data: CustomerHit[] }>(`/organisations/${orgId}/customers?limit=6&q=${encodeURIComponent(query.trim())}`).then((r) => setHits(r.data)).catch(() => setHits([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [orgId, query]);

  async function copy() {
    if (!preview) return;
    await navigator.clipboard.writeText(preview.subject ? `${preview.subject}\n\n${preview.text}` : preview.text);
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  }

  return <aside className="panel tpl-preview" aria-label="Preview">
    <div className="panel-heading"><div className="panel-title">Preview</div>
      <button type="button" className="chip-button" onClick={() => void copy()} disabled={!preview}><Copy size={12} /> {copied ? "Copied" : "Copy text"}</button></div>
    <div className="tpl-preview-for">
      {customer ? <div className="tpl-preview-who"><span>For <strong>{customer.fullName}</strong></span><button type="button" className="text-link" onClick={() => setCustomer(null)}>Use sample</button></div>
        : <div className="tpl-preview-search">
          <input aria-label="Preview for a customer" placeholder="Sample customer · search a real one" value={query} onChange={(e) => setQuery(e.target.value)} />
          {hits.length > 0 && <ul className="tpl-hits">{hits.map((h) => <li key={h.id}><button type="button" onClick={() => { setCustomer(h); setQuery(""); setHits([]); }}>{h.fullName}<span className="muted">{h.email || h.phone}</span></button></li>)}</ul>}
        </div>}
    </div>
    {error && <div className="error-box" role="alert">{error}</div>}
    {preview && <>
      {preview.missing.length > 0 && <ul className="tpl-missing" role="status">{preview.missing.map((m) => <li key={m}>{m}</li>)}</ul>}
      <div className={`mock mock-${form.channel.toLowerCase()}`}>
        {form.channel === "EMAIL" && <div className="mock-email">
          <div className="mock-email-subject">{preview.subject || <span className="muted">No subject</span>}</div>
          {preview.html ? <div className="mock-email-body" dangerouslySetInnerHTML={{ __html: preview.html }} /> : <div className="mock-email-body pre">{preview.text}</div>}
        </div>}
        {form.channel === "WHATSAPP" && <div className="mock-bubble wa"><WhatsAppText text={preview.text} /></div>}
        {form.channel === "SMS" && <div className="mock-bubble sms">{preview.text}</div>}
        {form.channel === "LINKEDIN" && <div className="mock-linkedin"><div className="mock-linkedin-head">LinkedIn message · copy and send it yourself</div><div className="pre">{preview.text}</div></div>}
        {form.channel === "CALL" && <div className="mock-script"><div className="mock-linkedin-head">Call script</div><div className="pre">{preview.text}</div></div>}
      </div>
      <p className="form-hint">{preview.copyOnly ? "Not sent by ZyvaConnect: copy it when you need it." : customer ? "Exactly what this customer would get, if their consent allows." : "With sample values. Search for a customer to see their details filled in."}</p>
    </>}
  </aside>;
}

/** WhatsApp's own marks, *bold* and _italic_, shown as they will look (no HTML from text). */
function WhatsAppText({ text }: { text: string }) {
  const parts = text.split(/(\*[^*\n]+\*|_[^_\n]+_)/g);
  return <>{parts.map((p, i) => /^\*[^*\n]+\*$/.test(p) ? <strong key={i}>{p.slice(1, -1)}</strong> : /^_[^_\n]+_$/.test(p) ? <em key={i}>{p.slice(1, -1)}</em> : <Fragment key={i}>{p}</Fragment>)}</>;
}
