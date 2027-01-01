"use client";

import { useRef, useState } from "react";
import { ImageUp, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { OrgMark, useOrgLogo } from "@/components/logo";
import { useWorkspace, WORKSPACE_CHANGED } from "@/lib/workspace";

const MAX_BYTES = 512 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/webp"];

/** Company logo: shown in the sidebar and on the website enquiry form. The server checks and cleans the file. */
export function LogoUpload({ organisationId, name, canEdit }: { organisationId: string; name: string; canEdit: boolean }) {
  const workspace = useWorkspace(organisationId);
  const [version, setVersion] = useState<number | null | undefined>(undefined);
  const current = version === undefined ? workspace?.logoVersion ?? null : version;
  const url = useOrgLogo(organisationId, current);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dragging, setDragging] = useState(false);

  async function upload(file: File) {
    setError(""); setNotice("");
    if (!TYPES.includes(file.type)) { setError("Use a PNG, JPEG or WebP image. SVG files can't be used."); return; }
    if (file.size > MAX_BYTES) { setError("The logo must be 512 KB or smaller."); return; }
    setBusy(true);
    try {
      const image = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("The file could not be read"));
        reader.readAsDataURL(file);
      });
      const saved = await api<{ version: number }>(`/organisations/${organisationId}/logo`, { method: "PUT", body: JSON.stringify({ image }) });
      setVersion(saved.version); setNotice("Logo updated");
      window.dispatchEvent(new Event(WORKSPACE_CHANGED));
    } catch (e) { setError(e instanceof Error ? e.message : "Upload failed"); }
    finally { setBusy(false); if (input.current) input.current.value = ""; }
  }
  async function remove() {
    if (!confirm("Remove the logo? Your initials will show instead.")) return;
    setBusy(true); setError(""); setNotice("");
    try { await api(`/organisations/${organisationId}/logo`, { method: "DELETE" }); setVersion(null); setNotice("Logo removed"); window.dispatchEvent(new Event(WORKSPACE_CHANGED)); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not remove"); }
    finally { setBusy(false); }
  }

  return <section className="panel">
    <div className="panel-heading"><div><div className="panel-title">Company logo</div>
      <div className="panel-description">Shown in your workspace and on your website enquiry form. Square images work best.</div></div></div>
    <div className={`logo-drop${dragging ? " dragging" : ""}`}
      onDragOver={(e) => { if (!canEdit) return; e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { e.preventDefault(); setDragging(false); const f = e.dataTransfer.files[0]; if (canEdit && f) void upload(f); }}>
      <OrgMark name={name} size={72} src={url} />
      <div className="logo-drop-text">
        <strong>{current ? "Your logo" : "No logo yet"}</strong>
        <span>{current ? "Your initials show wherever the logo isn't available." : "Until you add one, your initials are shown in a colour picked for you."}</span>
        <small>PNG, JPEG or WebP, up to 512 KB, 16 to 4,096 pixels a side. Location and camera details in the file are removed.</small>
        {canEdit ? <div className="form-actions" style={{ marginTop: 8 }}>
          <button type="button" className="button secondary" disabled={busy} onClick={() => input.current?.click()}><ImageUp size={15} /> {busy ? "Uploading…" : current ? "Replace" : "Upload logo"}</button>
          {current && <button type="button" className="chip-button danger" disabled={busy} onClick={() => void remove()}><Trash2 size={12} /> Remove</button>}
          <span className="muted">or drop an image here</span>
        </div> : <small>Changing the logo needs the "Manage settings" permission.</small>}
      </div>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} />
    </div>
    {error && <div className="error-box" role="alert" style={{ marginTop: 12 }}>{error}</div>}
    {notice && <p className="success-text" role="status" style={{ marginTop: 12 }}>{notice}</p>}
  </section>;
}
