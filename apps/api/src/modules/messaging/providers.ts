import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

/** `html`: the HTML part of a rich-text email (body is then its plain-text part). */
export type SendRequest = { to: string; subject?: string | null; body: string; html?: string; providerTemplate?: string | null; language: string; params: string[] };
export type SendResult = { providerMessageId: string };
export class ProviderError extends Error {}

/** Email via the platform's AWS SES account; `sender` is a verified from-address. */
export async function sendSesEmail(sender: string, req: SendRequest): Promise<SendResult> {
  const ses = new SESv2Client({ region: process.env.AWS_REGION ?? "ap-south-1" });
  const out = await ses.send(new SendEmailCommand({
    FromEmailAddress: sender, Destination: { ToAddresses: [req.to] },
    Content: { Simple: { Subject: { Data: req.subject || "Message from your clinic", Charset: "UTF-8" }, Body: { Text: { Data: req.body, Charset: "UTF-8" }, ...(req.html ? { Html: { Data: req.html, Charset: "UTF-8" } } : {}) } } },
  })).catch((e: Error) => { throw new ProviderError(`SES: ${e.message}`); });
  return { providerMessageId: out.MessageId ?? "" };
}

/**
 * SMS via MSG91 Flow API (India, DLT): `providerTemplate` is the approved MSG91 template/flow ID.
 * Template variables are sent as var1..varN in placeholder order.
 */
export async function sendMsg91Sms(sender: string, creds: { authKey: string }, req: SendRequest): Promise<SendResult> {
  if (!req.providerTemplate) throw new ProviderError("SMS in India needs an approved DLT template: set the MSG91 template ID on this template");
  const recipient: Record<string, string> = { mobiles: req.to };
  req.params.forEach((p, i) => { recipient[`var${i + 1}`] = p; });
  const res = await fetch("https://control.msg91.com/api/v5/flow/", {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { authkey: creds.authKey, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ template_id: req.providerTemplate, sender, short_url: "0", recipients: [recipient] }),
  }).catch((e: Error) => { throw new ProviderError(`MSG91: ${e.message}`); });
  const json = await res.json().catch(() => ({})) as { type?: string; message?: string };
  if (!res.ok || json.type === "error") throw new ProviderError(`MSG91: ${json.message ?? res.status}`);
  return { providerMessageId: json.message ?? "" };
}

/**
 * WhatsApp via Meta Cloud API. Business-initiated messages must use an approved template:
 * `providerTemplate` is its name; body parameters are filled in placeholder order.
 */
export async function sendWhatsApp(phoneNumberId: string, creds: { accessToken: string }, req: SendRequest): Promise<SendResult> {
  if (!req.providerTemplate) throw new ProviderError("WhatsApp needs an approved Meta template name on this template");
  const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`, {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${creds.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp", to: req.to, type: "template",
      template: { name: req.providerTemplate, language: { code: req.language }, ...(req.params.length ? { components: [{ type: "body", parameters: req.params.map((text) => ({ type: "text", text })) }] } : {}) },
    }),
  }).catch((e: Error) => { throw new ProviderError(`WhatsApp: ${e.message}`); });
  const json = await res.json().catch(() => ({})) as { messages?: Array<{ id: string }>; error?: { message?: string } };
  if (!res.ok || !json.messages?.[0]) throw new ProviderError(`WhatsApp: ${json.error?.message ?? res.status}`);
  return { providerMessageId: json.messages[0].id };
}

/**
 * A free-text WhatsApp reply (Inbox). Meta accepts one only within 24 hours of the customer's last
 * message; the caller checks that window first, and Meta rejects it otherwise.
 */
export async function sendWhatsAppText(phoneNumberId: string, creds: { accessToken: string }, req: { to: string; body: string }): Promise<SendResult> {
  const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}/messages`, {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${creds.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to: req.to, type: "text", text: { preview_url: false, body: req.body } }),
  }).catch((e: Error) => { throw new ProviderError(`WhatsApp: ${e.message}`); });
  const json = await res.json().catch(() => ({})) as { messages?: Array<{ id: string }>; error?: { message?: string } };
  if (!res.ok || !json.messages?.[0]) throw new ProviderError(`WhatsApp: ${json.error?.message ?? res.status}`);
  return { providerMessageId: json.messages[0].id };
}

/**
 * Asks Meta about the phone-number ID with this token. Meta answers only when the token's business
 * has access to the number, so success proves the workspace controls it. Never throws: returns
 * false on any failure.
 */
export async function verifyWhatsAppNumber(phoneNumberId: string, creds: { accessToken: string }): Promise<boolean> {
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId)}?fields=id,display_phone_number`, {
      signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${creds.accessToken}` },
    });
    if (!res.ok) return false;
    const json = await res.json().catch(() => ({})) as { id?: string };
    return json.id === phoneNumberId;
  } catch { return false; }
}
