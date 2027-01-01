"use client";

import { DragEvent, useCallback, useEffect, useRef, useState } from "react";
import { Download, FileText, Presentation, Trash2, Upload } from "lucide-react";
import { api, apiDownload } from "@/lib/api";

type Kind = "PITCH_DECK" | "DOCUMENT";
type KFile = { id: string; kind: Kind; name: string; contentType: string; byteSize: number; textStatus: "EXTRACTED" | "NO_TEXT" | "FAILED"; textChars: number; aiUse: boolean; createdAt: string };
type List = { files: KFile[]; limits: { maxBytes: number; maxFiles: number; types: string[] }; storage: boolean };

const ACCEPT = ".pdf,.docx,.pptx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain,text/markdown";
const size = (n: number) => n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${Number((n / 1024 / 1024).toFixed(1))} MB`;
const TYPE: Record<string, string> = { "application/pdf": "PDF", "text/markdown; charset=utf-8": "Markdown", "text/plain; charset=utf-8": "Text" };
const typeLabel = (t: string) => TYPE[t] ?? (t.includes("presentation") ? "PowerPoint" : t.includes("wordprocessing") ? "Word" : "File");
const when = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

/** Pitch deck and company documents, at the top of Company knowledge. */
export function KnowledgeFiles({ orgId, canEdit }: { orgId: string; canEdit: boolean }) {
  const base = `/organisations/${orgId}/knowledge/files`;
  const [list, setList] = useState<List | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState<Kind | null>(null);

  const load = useCallback(async () => {
    try { setList(await api<List>(base)); } catch (e) { setError(e instanceof Error ? e.message : "Unable to load files"); }
  }, [base]);
  useEffect(() => { void load(); }, [load]);

  async function upload(file: File, kind: Kind) {
    setError(""); setNotice("");
    if (list && file.size > list.limits.maxBytes) { setError(`"${file.name}" is larger than ${size(list.limits.maxBytes)}`); return; }
    setUploading(kind);
    try {
      const f = await api<KFile>(`${base}?kind=${kind}&name=${encodeURIComponent(file.name)}`, { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } });
      setNotice(f.textStatus === "EXTRACTED" ? `"${f.name}" uploaded. Turn on "AI can use" to let AI drafts and reply suggestions use it.` : `"${f.name}" uploaded. No text could be read from it (a scanned or image-only file), so AI can't use it.`);
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Upload failed"); } finally { setUploading(null); }
  }
  async function patch(f: KFile, body: Partial<Pick<KFile, "aiUse" | "kind">>) {
    setError(""); setNotice("");
    try { await api(`${base}/${f.id}`, { method: "PATCH", body: JSON.stringify(body) }); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Unable to save"); }
  }
  async function remove(f: KFile) {
    setError(""); setNotice("");
    try { await api(`${base}/${f.id}`, { method: "DELETE" }); setNotice(`"${f.name}" deleted`); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Unable to delete"); }
  }

  const deck = list?.files.find((f) => f.kind === "PITCH_DECK");
  const docs = list?.files.filter((f) => f.kind === "DOCUMENT") ?? [];
  const full = list ? list.files.length >= list.limits.maxFiles : false;
  const off = !list?.storage;

  return <section className="panel kfiles" aria-labelledby="kfiles-title">
    <div className="panel-heading"><div>
      <div className="panel-title" id="kfiles-title">Files</div>
      <div className="panel-description">Your pitch deck and company documents. PDF, Word, PowerPoint or text, up to {list ? size(list.limits.maxBytes) : "25 MB"} each. AI uses a file only when you turn on &quot;AI can use&quot; for it; its text is then sent to your chosen AI provider.</div>
    </div>{list && <span className="muted kfiles-count">{list.files.length} of {list.limits.maxFiles}</span>}</div>
    {error && <div className="error-box" role="alert">{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}
    {list && off && <div className="form-message" role="status">File uploads aren&apos;t set up on this server yet. Ask your Zyva administrator.</div>}
    {!list && !error && <div className="kfiles-grid"><span className="skeleton" style={{ height: 96 }} /><span className="skeleton" style={{ height: 96 }} /></div>}
    {list && <div className="kfiles-grid">
      <div className="kfiles-slot">
        <div className="kfiles-slot-head"><Presentation size={15} aria-hidden="true" /> Pitch deck</div>
        {deck ? <FileRow f={deck} canEdit={canEdit} orgId={orgId} onPatch={patch} onRemove={remove} />
          : <Drop kind="PITCH_DECK" label="Upload your pitch deck" hint="One file: the deck you show investors or clients" disabled={!canEdit || off || full} busy={uploading === "PITCH_DECK"} onFile={upload} />}
      </div>
      <div className="kfiles-slot">
        <div className="kfiles-slot-head"><FileText size={15} aria-hidden="true" /> Company documents <span className="tab-count">{docs.length}</span></div>
        {docs.map((f) => <FileRow key={f.id} f={f} canEdit={canEdit} orgId={orgId} onPatch={patch} onRemove={remove} />)}
        <Drop kind="DOCUMENT" label={docs.length ? "Add another document" : "Upload company documents"} hint="Brochures, price lists, policies, profiles" compact={docs.length > 0} disabled={!canEdit || off || full} busy={uploading === "DOCUMENT"} onFile={upload} />
      </div>
    </div>}
    {list && full && <p className="form-hint">You&apos;ve reached {list.limits.maxFiles} files. Delete one to add another.</p>}
  </section>;
}

function Drop({ kind, label, hint, compact, disabled, busy, onFile }: { kind: Kind; label: string; hint: string; compact?: boolean; disabled: boolean; busy: boolean; onFile: (f: File, k: Kind) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const drop = (e: DragEvent) => { e.preventDefault(); setOver(false); if (disabled || busy) return; const f = e.dataTransfer.files[0]; if (f) onFile(f, kind); };
  return <div className={`kfiles-drop ${compact ? "compact" : ""} ${over ? "over" : ""} ${disabled ? "disabled" : ""}`}
    onDragOver={(e) => { e.preventDefault(); if (!disabled) setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
    <button type="button" className="button secondary compact" disabled={disabled || busy} onClick={() => input.current?.click()}><Upload size={14} aria-hidden="true" /> {busy ? "Uploading…" : label}</button>
    {!compact && <span className="form-hint">{hint}, or drop a file here</span>}
    <input ref={input} type="file" hidden accept={ACCEPT} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onFile(f, kind); }} />
  </div>;
}

function FileRow({ f, canEdit, orgId, onPatch, onRemove }: { f: KFile; canEdit: boolean; orgId: string; onPatch: (f: KFile, b: { aiUse?: boolean }) => Promise<void>; onRemove: (f: KFile) => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dlError, setDlError] = useState("");
  const readable = f.textStatus === "EXTRACTED";
  return <div className="kfile">
    <div className="kfile-main">
      <div className="kfile-name" title={f.name}>{f.name}</div>
      <div className="kfile-meta">{typeLabel(f.contentType)} · {size(f.byteSize)} · {when(f.createdAt)}{!readable && <> · <span className="kfile-warn">{f.textStatus === "FAILED" ? "Text couldn't be read" : "No text found"}</span></>}</div>
      {dlError && <div className="error-text">{dlError}</div>}
    </div>
    <label className="kfile-ai" title={readable ? "Let AI drafts and reply suggestions use this file" : "No text could be read from this file"}>
      <span className="switch"><input type="checkbox" aria-label={`AI can use ${f.name}`} checked={f.aiUse} disabled={!canEdit || !readable || busy} onChange={async (e) => { setBusy(true); await onPatch(f, { aiUse: e.target.checked }); setBusy(false); }} /><span aria-hidden="true" /></span>
      <span>AI can use</span>
    </label>
    <div className="kfile-actions">
      <button type="button" className="icon-button" aria-label={`Download ${f.name}`} title="Download" onClick={() => apiDownload(`/organisations/${orgId}/knowledge/files/${f.id}/download`, f.name).catch((e) => setDlError(e instanceof Error ? e.message : "Download failed"))}><Download size={15} /></button>
      {canEdit && (confirm
        ? <><button type="button" className="button danger compact" disabled={busy} onClick={async () => { setBusy(true); await onRemove(f); setBusy(false); setConfirm(false); }}>Delete</button><button type="button" className="button secondary compact" onClick={() => setConfirm(false)}>Keep</button></>
        : <button type="button" className="icon-button" aria-label={`Delete ${f.name}`} title="Delete" onClick={() => setConfirm(true)}><Trash2 size={15} /></button>)}
    </div>
  </div>;
}
