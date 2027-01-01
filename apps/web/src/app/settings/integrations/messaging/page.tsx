"use client";

import { FormEvent, useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Check, Copy, FileText, Linkedin, Mail, MessageSquareText, MessagesSquare, Phone } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { IntegrationsTabs } from "@/components/integrations-tabs";
import { BrandIcon } from "@/components/brand-icons";
import { SidePanel } from "@/components/knowledge-items";
import { api, API_URL } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type ChannelName = "WHATSAPP" | "EMAIL" | "SMS";
type Channel = { channel: ChannelName; provider: string; configured: boolean; active: boolean; sender: string | null; hasCredentials: boolean; verified?: boolean; verifyError?: string };
type Template = { id: string; channel: string; status: "DRAFT" | "PUBLISHED"; draft: unknown };

/** Everything the page says about each sending channel: what it is, who provides it, and how to set it up. */
const INFO: Record<ChannelName, {
  label: string; provider: string; mark: ReactNode; tile: string; sender: string; senderHint: string;
  secret?: { label: string; key: "accessToken" | "authKey" }; steps: ReactNode[];
}> = {
  WHATSAPP: {
    label: "WhatsApp", provider: "WhatsApp Business Platform (Meta Cloud API)", tile: "#e7f8ee",
    mark: <BrandIcon brand="WhatsApp" size={22} />,
    sender: "Phone number ID", senderHint: "A number, not the phone number itself: WhatsApp → API setup in your Meta app",
    secret: { label: "Permanent access token", key: "accessToken" },
    steps: [
      <>In <strong>Meta for Developers</strong>, create a Business app and add the WhatsApp product.</>,
      <>Add and verify your business phone number under <strong>WhatsApp → API setup</strong>, then copy its <strong>Phone number ID</strong>.</>,
      <>In <strong>Meta Business Settings</strong>, create a system user with access to your WhatsApp account and generate a permanent token with the <code>whatsapp_business_messaging</code> permission.</>,
      <>Get each message approved in <strong>WhatsApp Manager</strong>, and enter the same template name on the ZyvaConnect template.</>,
    ],
  },
  EMAIL: {
    label: "Email", provider: "Amazon SES", tile: "#fff3e0",
    mark: <Mail size={20} color="#c46a00" />,
    sender: "From-address", senderHint: "e.g. hello@yourcompany.com, verified in Amazon SES",
    steps: [
      <>Emails go out through the <strong>Amazon SES</strong> account this ZyvaConnect server uses.</>,
      <>Ask your ZyvaConnect administrator to verify your address or your whole domain in SES, with DKIM set up so emails don&apos;t land in spam.</>,
      <>Enter that address here. Replies go to it like any other email.</>,
    ],
  },
  SMS: {
    label: "SMS", provider: "MSG91 (India, DLT)", tile: "#eef3ff",
    mark: <MessageSquareText size={20} color="#2f5bd3" />,
    sender: "Sender ID", senderHint: "6 letters, registered on DLT, e.g. ZYVACN",
    secret: { label: "MSG91 auth key", key: "authKey" },
    steps: [
      <>Register your business and a 6-letter <strong>sender ID</strong> on a DLT portal (Jio, Airtel, Vi or BSNL), as Indian rules require.</>,
      <>Register each SMS text on DLT, add it in <strong>MSG91</strong>, and put MSG91&apos;s template ID on the ZyvaConnect template.</>,
      <>Copy your <strong>auth key</strong> from MSG91 and enter it here.</>,
    ],
  },
};

function state(c: Channel) {
  if (!c.configured) return { label: "Not set up", tone: "" };
  return c.active ? { label: "Connected", tone: "green" } : { label: "Paused", tone: "amber" };
}

export default function MessagingSettingsPage() {
  const orgId = useOrganisationId();
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [open, setOpen] = useState<ChannelName | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    const [c, t, access] = await Promise.all([
      api<Channel[]>(`/organisations/${orgId}/messaging/channels`),
      api<Template[]>(`/organisations/${orgId}/messaging/templates`),
      api<{ permissions: string[] }>(`/organisations/${orgId}/access`).catch(() => ({ permissions: [] as string[] })),
    ]);
    setChannels(c); setTemplates(t); setCanEdit(access.permissions.includes("integrations.manage"));
  }, [orgId]);
  useEffect(() => { void load().catch((e) => setError(e instanceof Error ? e.message : "Messaging could not be loaded")); }, [load]);

  const count = (channel: string) => templates.filter((t) => t.channel === channel && t.status === "PUBLISHED").length;
  const connected = channels?.filter((c) => c.configured && c.active).length ?? 0;
  const editing = channels?.find((c) => c.channel === open) ?? null;

  return <AppShell section="Messaging channels">
    <div className="page-head"><div><h1>Integrations</h1>
      <p>Connect the channels you talk to customers on, with your own provider accounts. Messages go out only where consent allows: marketing needs a recorded opt-in on that channel, and a withdrawal blocks sending.</p></div>
      <Link className="button secondary" href="/settings/templates"><FileText size={15} /> Templates</Link></div>
    <IntegrationsTabs />
    {error && <div className="error-box" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
    {notice && <div className="form-message success" role="status">{notice}</div>}

    <div className="section-head"><h2>Sending channels</h2><span className="muted">{channels ? `${connected} of ${channels.length} connected` : "Loading…"}</span></div>
    <div className="channel-grid">
      {(channels ?? []).map((c) => { const info = INFO[c.channel]; const s = state(c);
        return <article className="channel-card" key={c.channel}>
          <div className="channel-card-top">
            <span className="channel-tile" style={{ background: info.tile }}>{info.mark}</span>
            <span className={`badge ${s.tone}`}>{s.tone === "green" && <span className="live-dot" aria-hidden />}{s.label}</span>
          </div>
          <div className="channel-name">{info.label}</div>
          <div className="channel-provider">{info.provider}</div>
          <dl className="channel-facts">
            <div><dt>{info.sender}</dt><dd>{c.sender ?? "—"}</dd></div>
            <div><dt>Published templates</dt><dd>{count(c.channel)}</dd></div>
            {c.channel === "WHATSAPP" && c.configured && <div><dt>Replies in Inbox</dt><dd>{c.verified ? "On" : <span className="warn-text">Number not verified</span>}</dd></div>}
          </dl>
          <button type="button" className={c.configured ? "button secondary" : "button"} onClick={() => setOpen(c.channel)}>{c.configured ? (canEdit ? "Manage" : "View") : canEdit ? "Connect" : "View setup"}</button>
        </article>; })}
      {!channels && !error && [0, 1, 2].map((i) => <article className="channel-card" key={i} aria-hidden><span className="skeleton" style={{ height: 40, width: 40 }} /><span className="skeleton" style={{ height: 14, width: "60%" }} /><span className="skeleton" style={{ height: 12, width: "80%" }} /></article>)}
    </div>

    <div className="section-head"><h2>Copied by your team</h2><span className="muted">No setup needed</span></div>
    <div className="channel-grid">
      <CopyCard icon={<Linkedin size={20} color="#0a66c2" />} tile="#e8f1fb" name="LinkedIn" text="Connection notes and messages, filled in for each customer for you to send on LinkedIn. LinkedIn doesn't allow automated messaging." count={count("LINKEDIN")} />
      <CopyCard icon={<Phone size={20} color="#18794e" />} tile="#e9f6ee" name="Call scripts" text="What to say on a call, with the customer's details filled in on their page." count={count("CALL")} />
    </div>

    <div className="section-head"><h2>Ads and lead sources</h2><span className="muted">Enquiries arrive as leads, tagged with where they came from</span></div>
    <AdSources organisationId={orgId} canEdit={canEdit} />

    {editing && <ChannelPanel organisationId={orgId} channel={editing} canEdit={canEdit} onClose={() => setOpen(null)}
      onSaved={async (message) => { setOpen(null); setNotice(message); setError(""); await load(); }} />}
  </AppShell>;
}

function CopyCard({ icon, tile, name, text, count }: { icon: ReactNode; tile: string; name: string; text: string; count: number }) {
  return <article className="channel-card">
    <div className="channel-card-top"><span className="channel-tile" style={{ background: tile }}>{icon}</span><span className="badge">Copy and send</span></div>
    <div className="channel-name">{name}</div>
    <p className="channel-text">{text}</p>
    <dl className="channel-facts"><div><dt>Published templates</dt><dd>{count}</dd></div></dl>
    <Link className="button secondary" href="/settings/templates">Write templates</Link>
  </article>;
}

/** Setup steps and the connection form for one channel. Keys are write-only: the API never returns them. */
function ChannelPanel({ organisationId, channel, canEdit, onClose, onSaved }: { organisationId: string; channel: Channel; canEdit: boolean; onClose: () => void; onSaved: (message: string) => Promise<void> }) {
  const info = INFO[channel.channel];
  const [sender, setSender] = useState(channel.sender ?? "");
  const [secret, setSecret] = useState("");
  const [active, setActive] = useState(channel.configured ? channel.active : true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError("");
    try {
      const credentials = info.secret && secret ? { [info.secret.key]: secret } : undefined;
      const saved = await api<Channel>(`/organisations/${organisationId}/messaging/channels`, { method: "PUT", body: JSON.stringify({ channel: channel.channel, sender, active, credentials }) });
      // WhatsApp: Meta confirmed (or not) that this token controls the number; replies need that.
      if (saved.verifyError === "WHATSAPP_NUMBER_IN_USE") { setError("Saved, but another Zyva Connect workspace has already verified this WhatsApp number, so customer replies go there. If it's yours, contact support."); await onSaved(`${info.label} saved`); return; }
      if (saved.verifyError === "WHATSAPP_NUMBER_NOT_VERIFIED") { setError("Saved, but Meta didn't confirm that this access token controls this phone number ID, so customer replies can't reach the Inbox. Check both in Meta Business Manager and save again."); return; }
      await onSaved(`${info.label} ${active ? "connected" : "saved, sending paused"}${saved.verified ? ". Customer replies will appear in the Inbox." : ""}`);
    } catch (err) { setError(err instanceof Error ? err.message : "Could not save"); }
    finally { setBusy(false); }
  }

  return <SidePanel title={`${channel.configured ? "Manage" : "Connect"} ${info.label}`} onClose={onClose}>
    <form className="side-panel-body" onSubmit={save}>
      <div className="channel-panel-head"><span className="channel-tile" style={{ background: info.tile }}>{info.mark}</span>
        <div><strong>{info.label}</strong><span>{info.provider}</span></div></div>
      <ol className="setup-steps">{info.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
      <fieldset className="side-panel-fields" disabled={!canEdit || busy}>
        <div className="field"><label htmlFor="ch-sender">{info.sender}</label>
          <input id="ch-sender" required maxLength={200} type={channel.channel === "EMAIL" ? "email" : "text"} value={sender} onChange={(e) => setSender(e.target.value)} />
          <small className="form-hint">{info.senderHint}</small></div>
        {info.secret && <div className="field"><label htmlFor="ch-secret">{info.secret.label}</label>
          <input id="ch-secret" type="password" autoComplete="off" required={!channel.hasCredentials} placeholder={channel.hasCredentials ? "Saved. Leave blank to keep it" : ""} value={secret} onChange={(e) => setSecret(e.target.value)} />
          <small className="form-hint">Stored encrypted and never shown again.</small></div>}
        <label className="switch-row"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /><span><strong>Sending on</strong><small>Turn off to pause every message on this channel without losing the settings.</small></span></label>
      </fieldset>
      {error && <div className="error-box" role="alert">{error}</div>}
      {canEdit ? <div className="form-actions"><button className="button" disabled={busy}>{busy ? "Saving…" : channel.configured ? "Save" : "Connect"}</button><button type="button" className="button secondary" onClick={onClose}>Cancel</button></div>
        : <p className="form-hint">Changing channels needs the "Manage integrations" permission.</p>}
    </form>
  </SidePanel>;
}

type AdConnection = { id: string; platform: "GOOGLE_ADS"; keyHint: string; active: boolean; leadCount: number; lastLeadAt: string | null; lastTestAt: string | null; webhookPath: string };
const when = (d: string | null) => d ? new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "Never";

/** Ad platforms: Google Ads sends leads directly; the others arrive through links and integrations. */
function AdSources({ organisationId, canEdit }: { organisationId: string; canEdit: boolean }) {
  const [google, setGoogle] = useState<AdConnection | null | undefined>(undefined);
  const [formKey, setFormKey] = useState<string | null>(null);
  const [open, setOpen] = useState<null | "google" | "gbp" | "chatgpt">(null);
  const [origin, setOrigin] = useState("");
  const load = useCallback(async () => {
    if (!organisationId) return;
    setOrigin(window.location.origin);
    const settings = await api<{ publicLeadKey: string }>(`/organisations/${organisationId}/settings`).catch(() => null);
    setFormKey(settings?.publicLeadKey ?? null);
    if (canEdit) setGoogle((await api<AdConnection[]>(`/organisations/${organisationId}/ad-leads`).catch(() => [])).find((c) => c.platform === "GOOGLE_ADS") ?? null);
    else setGoogle(null);
  }, [organisationId, canEdit]);
  useEffect(() => { void load(); }, [load]);
  const tracked = (source: string) => formKey ? `${origin}/capture?key=${encodeURIComponent(formKey)}&source=${source}` : "";

  return <>
    <div className="channel-grid">
      <article className="channel-card">
        <div className="channel-card-top"><span className="channel-tile" style={{ background: "#eef4ff" }}><BrandIcon brand="GoogleAds" size={22} /></span>
          <span className={`badge ${google?.active ? "green" : google ? "amber" : ""}`}>{google?.active && <span className="live-dot" aria-hidden />}{google ? (google.active ? "Connected" : "Paused") : "Not connected"}</span></div>
        <div className="channel-name">Google Ads</div>
        <div className="channel-provider">Lead form assets, sent straight in</div>
        <dl className="channel-facts"><div><dt>Leads received</dt><dd>{google?.leadCount ?? 0}</dd></div><div><dt>Last lead</dt><dd>{when(google?.lastLeadAt ?? null)}</dd></div></dl>
        <button type="button" className={google ? "button secondary" : "button"} disabled={!canEdit} onClick={() => setOpen("google")}>{google ? "Manage" : "Connect"}</button>
      </article>
      <article className="channel-card">
        <div className="channel-card-top"><span className="channel-tile" style={{ background: "#eef2fb" }}><BrandIcon brand="Meta" size={22} /></span><span className="badge">Through Zapier or Make</span></div>
        <div className="channel-name">Meta lead ads</div>
        <div className="channel-provider">Facebook and Instagram lead forms</div>
        <p className="channel-text">Zapier or Make sends each lead to ZyvaConnect with an API key. Repeat enquirers are matched to existing customers.</p>
        <span className="brand-row" aria-hidden><BrandIcon brand="Facebook" size={16} /><BrandIcon brand="Instagram" size={16} /><BrandIcon brand="Zapier" size={16} /><BrandIcon brand="Make" size={16} /></span>
        <Link className="button secondary" href="/settings/integrations">Set up <ArrowRight size={14} /></Link>
      </article>
      <article className="channel-card">
        <div className="channel-card-top"><span className="channel-tile" style={{ background: "#eef4ff" }}><BrandIcon brand="Google" size={20} /></span><span className="badge">Tracked link</span></div>
        <div className="channel-name">Google Business Profile</div>
        <div className="channel-provider">Your listing on Google Search and Maps</div>
        <p className="channel-text">Use your tracked enquiry link as the website or booking link on your profile, so those enquiries are counted as Google Business Profile.</p>
        <button type="button" className="button secondary" onClick={() => setOpen("gbp")}>Get link</button>
      </article>
      <article className="channel-card">
        <div className="channel-card-top"><span className="channel-tile" style={{ background: "#f1f3f5" }}><MessagesSquare size={20} color="#1c2024" /></span><span className="badge">Tracked link</span></div>
        <div className="channel-name">ChatGPT ads</div>
        <div className="channel-provider">Ads shown in ChatGPT conversations</div>
        <p className="channel-text">Set your tracked enquiry link as the ad&apos;s destination. ChatGPT ads don&apos;t send leads to CRMs, so enquiries come through your form.</p>
        <button type="button" className="button secondary" onClick={() => setOpen("chatgpt")}>Get link</button>
      </article>
    </div>
    {open === "google" && <GoogleAdsPanel organisationId={organisationId} connection={google ?? null} onClose={() => setOpen(null)} onChanged={load} />}
    {open === "gbp" && <TrackedLinkPanel title="Google Business Profile" link={tracked("google-business-profile")} onClose={() => setOpen(null)} steps={[
      <>Open your profile in <strong>Google Business Profile</strong> (search your business name on Google while signed in, then <strong>Edit profile</strong>).</>,
      <>Under <strong>Contact</strong>, set this link as your <strong>website</strong>, or under <strong>Bookings</strong> as your appointment link.</>,
      <>Enquiries from the form appear in Leads with the source <strong>Google Business Profile</strong>.</>,
    ]} />}
    {open === "chatgpt" && <TrackedLinkPanel title="ChatGPT ads" link={tracked("chatgpt-ads")} onClose={() => setOpen(null)} steps={[
      <>In <strong>ChatGPT Ads Manager</strong>, open your campaign&apos;s ad and set this link as the <strong>destination URL</strong>.</>,
      <>People who tap the ad land on your enquiry form. Their enquiries appear in Leads with the source <strong>ChatGPT Ads</strong>.</>,
      <>Add your monthly spend for ChatGPT Ads in Insights to see cost per lead.</>,
    ]} />}
  </>;
}

function CopyLine({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="field"><label>{label}</label><div className="copy-field"><input readOnly value={value} onFocus={(e) => e.target.select()} />
    <button type="button" className="button secondary" disabled={!value} onClick={() => { void navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? "Copied" : "Copy"}</button></div></div>;
}

function TrackedLinkPanel({ title, link, steps, onClose }: { title: string; link: string; steps: ReactNode[]; onClose: () => void }) {
  return <SidePanel title={title} onClose={onClose}><div className="side-panel-body">
    <ol className="setup-steps">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
    {link ? <CopyLine label="Your tracked enquiry link" value={link} /> : <p className="muted">Loading your link…</p>}
    <p className="form-hint">The link opens your website enquiry form. Turning the form off in Lead capture stops these enquiries too.</p>
  </div></SidePanel>;
}

function GoogleAdsPanel({ organisationId, connection, onClose, onChanged }: { organisationId: string; connection: AdConnection | null; onClose: () => void; onChanged: () => Promise<void> }) {
  const [key, setKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = `/organisations/${organisationId}/ad-leads`;
  const url = connection || key ? `${API_URL}${connection?.webhookPath ?? ""}` : "";
  async function run(fn: () => Promise<void>) { setBusy(true); setError(""); try { await fn(); await onChanged(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); } }
  const issue = () => run(async () => { const r = await api<AdConnection & { key: string }>(`${base}/google-ads/key`, { method: "POST" }); setKey(r.key); });

  return <SidePanel title={connection ? "Manage Google Ads" : "Connect Google Ads"} onClose={onClose}><div className="side-panel-body">
    <div className="channel-panel-head"><span className="channel-tile" style={{ background: "#eef4ff" }}><BrandIcon brand="GoogleAds" size={22} /></span>
      <div><strong>Google Ads lead forms</strong><span>Each lead is sent to ZyvaConnect the moment it&apos;s submitted</span></div></div>
    <ol className="setup-steps">
      <li>{connection ? "Your webhook URL and key are below." : <>Select <strong>Connect</strong> to get a webhook URL and key.</>}</li>
      <li>In <strong>Google Ads</strong>, open your lead form asset, go to <strong>Lead delivery → Webhook integration</strong>, and paste the URL and key.</li>
      <li>Select <strong>Send test data</strong>. The test shows here as received, and no lead is created.</li>
    </ol>
    {error && <div className="error-box" role="alert">{error}</div>}
    {!connection && <button type="button" className="button" disabled={busy} onClick={() => void issue()}>{busy ? "Connecting…" : "Connect"}</button>}
    {connection && <>
      <CopyLine label="Webhook URL" value={url} />
      {key ? <><CopyLine label="Key (shown once)" value={key} /><p className="form-hint">Paste it into Google Ads now. Only a fingerprint is kept, so it can&apos;t be shown again.</p></>
        : <div className="field"><label>Key</label><div className="copy-field"><input readOnly value={`••••••••${connection.keyHint}`} /><button type="button" className="button secondary" disabled={busy} onClick={() => { if (confirm("Make a new key? The old one stops working, so update it in every Google Ads lead form.")) void issue(); }}>New key</button></div></div>}
      <dl className="channel-facts"><div><dt>Leads received</dt><dd>{connection.leadCount}</dd></div><div><dt>Last lead</dt><dd>{when(connection.lastLeadAt)}</dd></div><div><dt>Last test</dt><dd>{when(connection.lastTestAt)}</dd></div></dl>
      <div className="form-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={() => void run(async () => { await api(`${base}/google-ads`, { method: "PATCH", body: JSON.stringify({ active: !connection.active }) }); })}>{connection.active ? "Pause" : "Resume"}</button>
        <button type="button" className="chip-button danger" disabled={busy} onClick={() => { if (confirm("Disconnect Google Ads? Leads already received stay.")) void run(async () => { await api(`${base}/google-ads`, { method: "DELETE" }); onClose(); }); }}>Disconnect</button>
      </div>
    </>}
  </div></SidePanel>;
}
