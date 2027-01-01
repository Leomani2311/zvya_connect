"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { Check, Copy, ExternalLink, Link2, ShieldCheck } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Settings = { name: string; publicLeadKey: string; privacyNoticeUrl: string | null; privacyNoticeVersion: string | null };
type Source = { name: string; active: boolean; leadCount: number; recentCount: number };
type Access = { permissions: string[] };

/** Tracked links the server recognises (?source=key → lead source); see TRACKED_SOURCES in the API. */
const TRACKED = [
  ["", "Website", "Your website or a link you share"],
  ["google-business-profile", "Google Business Profile", "The website button on your Google listing"],
  ["google-ads", "Google Ads", "Ads that send people to your form"],
  ["meta-ads", "Meta Ads", "Facebook and Instagram ads"],
  ["chatgpt-ads", "ChatGPT Ads", "Ads shown in ChatGPT conversations"],
] as const;

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return <button type="button" className="button secondary compact" onClick={() => { void navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>{done ? <><Check size={14} /> Copied</> : <><Copy size={14} /> {label}</>}</button>;
}

export default function LeadCapturePage() {
  const orgId = useOrganisationId();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [origin, setOrigin] = useState("");
  const [share, setShare] = useState<"link" | "embed">("link");
  const [tracked, setTracked] = useState<string>("");
  const [campaign, setCampaign] = useState("");
  const [privacy, setPrivacy] = useState({ url: "", version: "" });
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
    if (!orgId) return;
    api<Settings>(`/organisations/${orgId}/settings`).then((s) => { setSettings(s); setPrivacy({ url: s.privacyNoticeUrl ?? "", version: s.privacyNoticeVersion ?? "" }); }).catch((e) => setError(e.message));
    api<Source[]>(`/organisations/${orgId}/lead-sources?includeInactive=true&counts=true`).then(setSources).catch(() => setSources([]));
    api<Access>(`/organisations/${orgId}/access`).then((a) => setCanManage(a.permissions.includes("settings.manage"))).catch(() => setCanManage(false));
  }, [orgId]);

  const formUrl = settings ? `${origin}/capture?key=${encodeURIComponent(settings.publicLeadKey)}` : "";
  const trackedUrl = formUrl + (tracked ? `&source=${tracked}` : "") + (campaign.trim() ? `&utm_campaign=${encodeURIComponent(campaign.trim().slice(0, 100))}` : "");
  const embed = `<iframe src="${formUrl}" title="Contact ${settings?.name ?? "us"}" width="100%" height="680" style="border:0"></iframe>`;
  const count = (name: string) => sources.find((s) => s.name === name);
  const rows = TRACKED.map(([key, name, hint]) => ({ key, name, hint, n: count(name)?.recentCount ?? 0, total: count(name)?.leadCount ?? 0 }));
  const total90 = rows.reduce((n, r) => n + r.n, 0);
  const max = Math.max(1, ...rows.map((r) => r.n));

  async function savePrivacy(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(""); setSaved("");
    try {
      const s = await api<Settings>(`/organisations/${orgId}/settings`, { method: "PATCH", body: JSON.stringify({ privacyNoticeUrl: privacy.url.trim() || null, privacyNoticeVersion: privacy.version.trim() || null }) });
      setSettings(s); setSaved("Saved");
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to save"); } finally { setBusy(false); }
  }

  return <AppShell section="Lead capture">
    <div className="page-head">
      <div><h1>Lead capture</h1><p>Your enquiry form: share it, put it on your website, or use tracked links in ads. Every enquiry becomes a lead in your pipeline, and never counts as consent to marketing unless the person ticks the box.</p></div>
      {formUrl && <a className="button secondary" href={formUrl} target="_blank" rel="noreferrer"><ExternalLink size={15} /> Open form</a>}
    </div>
    {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

    {!settings ? <div className="panel"><span className="skeleton" style={{ width: "40%", height: 14 }} /></div> : <div className="capture-layout">
      <div className="capture-main">
        <section className="panel">
          <div className="panel-heading"><div><div className="panel-title">Share your form</div><div className="panel-description">Anyone with the link can send an enquiry. The form shows your business name, logo and privacy notice.</div></div>
            <div className="segmented" role="group" aria-label="Share as">{([["link", "Link"], ["embed", "Embed"]] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={share === k} onClick={() => setShare(k)}>{l}</button>)}</div></div>
          {share === "link" ? <div className="copy-row"><input readOnly aria-label="Form link" value={formUrl} onFocus={(e) => e.target.select()} /><CopyButton text={formUrl} label="Copy link" /></div>
            : <><pre className="code-box">{embed}</pre><div className="form-actions" style={{ marginTop: 8 }}><CopyButton text={embed} label="Copy embed code" /><span className="form-hint" style={{ margin: 0 }}>Paste it into your website builder where the form should appear.</span></div></>}
        </section>

        <section className="panel">
          <div className="panel-heading"><div><div className="panel-title">Tracked links</div><div className="panel-description">Use a tracked link as an ad&apos;s destination, so its enquiries are recorded under that source and show up in Insights with cost per lead.</div></div></div>
          <div className="track-pick" role="radiogroup" aria-label="Where the link goes">{TRACKED.map(([key, name, hint]) => <button type="button" key={key || "web"} role="radio" aria-checked={tracked === key} className="type-option" onClick={() => setTracked(key)}><Link2 size={16} /><span><strong>{name}</strong><small>{hint}</small></span></button>)}</div>
          <div className="field" style={{ marginTop: 16 }}><label htmlFor="c-campaign">Campaign name <span className="muted">(optional)</span></label><input id="c-campaign" maxLength={100} value={campaign} onChange={(e) => setCampaign(e.target.value)} placeholder="e.g. Diwali offer" /><span className="form-hint">Saved on each lead, so you can tell campaigns apart.</span></div>
          <div className="copy-row"><input readOnly aria-label="Tracked link" value={trackedUrl} onFocus={(e) => e.target.select()} /><CopyButton text={trackedUrl} label="Copy link" /></div>
          <p className="form-hint" style={{ marginBottom: 0 }}>Google Ads lead forms can also send leads straight in, without the form: set that up in <Link className="customer-link" href="/settings/integrations/messaging">Messaging</Link>.</p>
        </section>

        <section className="panel">
          <div className="panel-heading"><div><div className="panel-title"><ShieldCheck size={15} className="title-icon" />Privacy notice</div><div className="panel-description">Linked under the form. Change the version whenever the notice changes: each enquiry records the version it was sent under.</div></div></div>
          {canManage ? <form onSubmit={(e) => void savePrivacy(e)}>
            <div className="field-row">
              <div className="field"><label htmlFor="p-url">Link</label><input id="p-url" type="url" maxLength={500} value={privacy.url} onChange={(e) => { setPrivacy({ ...privacy, url: e.target.value }); setSaved(""); }} placeholder="https://yourbusiness.com/privacy" /></div>
              <div className="field"><label htmlFor="p-ver">Version</label><input id="p-ver" maxLength={40} value={privacy.version} onChange={(e) => { setPrivacy({ ...privacy, version: e.target.value }); setSaved(""); }} placeholder="e.g. 2027-01" /></div>
            </div>
            <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : "Save"}</button>{saved && <span className="saved-note">{saved}</span>}</div>
          </form> : <p className="muted" style={{ margin: 0 }}>{settings.privacyNoticeUrl ? <>Linked to <a className="customer-link" href={settings.privacyNoticeUrl} target="_blank" rel="noreferrer">{settings.privacyNoticeUrl}</a>{settings.privacyNoticeVersion ? `, version ${settings.privacyNoticeVersion}` : ""}.</> : "No privacy notice linked yet. An owner or admin can add one."}</p>}
          {!settings.privacyNoticeUrl && canManage && <p className="form-hint" style={{ marginBottom: 0 }}>Without a link, the form still explains what the details are used for, but a published privacy notice is recommended.</p>}
        </section>
      </div>

      <aside className="capture-side">
        <section className="panel">
          <div className="panel-title">Enquiries, last 90 days</div>
          <div className="metric-value" style={{ margin: "8px 0 4px" }}>{total90.toLocaleString("en-IN")}</div>
          <div className="metric-note">From the form and tracked links</div>
          <ul className="capture-sources">{rows.map((r) => <li key={r.key || "web"}><span>{r.name}</span><span className="source-bar"><span style={{ width: `${(r.n / max) * 100}%` }} /></span><span className="source-num">{r.n.toLocaleString("en-IN")}</span></li>)}</ul>
          <Link className="toolbar-link" href="/settings/fields?tab=sources">All lead sources</Link>
        </section>
        <section className="panel capture-preview">
          <div className="panel-title" style={{ marginBottom: 8 }}>Preview</div>
          <div className="preview-frame"><iframe src={formUrl} title="Enquiry form preview" tabIndex={-1} /></div>
        </section>
      </aside>
    </div>}
  </AppShell>;
}
