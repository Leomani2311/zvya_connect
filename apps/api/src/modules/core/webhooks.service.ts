import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { DatabaseService } from "./database.service.js";
import { decryptSecret } from "./totp.js";

export const WEBHOOK_EVENTS = ["lead.created", "lead.stage_changed", "customer.created", "appointment.created", "appointment.updated"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** True for loopback, private, link-local, CGNAT and other non-public addresses (IPv4 and IPv6). */
export function isPrivateAddress(ip: string) {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
    return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
  }
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/**
 * Rejects URLs that could reach internal services (SSRF): HTTPS only in production and the
 * host must resolve to public addresses. In development, http://localhost is allowed for testing.
 */
export async function assertSafeWebhookUrl(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new BadRequestException("Enter a full URL, e.g. https://example.com/hooks/zyva"); }
  const dev = process.env.NODE_ENV !== "production";
  if (url.username || url.password) throw new BadRequestException("URLs with credentials are not allowed");
  if (dev && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)) return url;
  if (url.protocol !== "https:") throw new BadRequestException("Webhook URLs must use https://");
  const addresses = isIP(url.hostname) ? [url.hostname] : (await lookup(url.hostname, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addresses.length) throw new BadRequestException("That host name could not be resolved");
  if (addresses.some(isPrivateAddress)) throw new BadRequestException("Webhook URLs must point to a public internet address");
  return url;
}

export const newWebhookSecret = () => `whsec_${randomBytes(24).toString("base64url")}`;

/** Signature the receiver recomputes: HMAC-SHA256(secret, `${timestamp}.${body}`). */
export const signWebhook = (secret: string, timestamp: number, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

@Injectable()
export class WebhooksService {
  private readonly log = new Logger("Webhooks");
  constructor(private readonly db: DatabaseService) {}

  /**
   * Queue delivery of an event to every active endpoint subscribed to it. Call only AFTER the
   * change has committed. Delivery runs in the background and never fails the caller.
   */
  emit(organisationId: string, event: WebhookEvent, data: Record<string, unknown>) {
    void this.deliverAll(organisationId, event, data).catch((e) => this.log.warn(`webhook fan-out failed: ${(e as Error).message}`));
  }

  private async deliverAll(organisationId: string, event: WebhookEvent, data: Record<string, unknown>) {
    const endpoints = await this.db.client.webhookEndpoint.findMany({ where: { organisationId, active: true, events: { has: event } } });
    const body = JSON.stringify({ id: `evt_${randomBytes(12).toString("hex")}`, type: event, createdAt: new Date().toISOString(), organisationId, data });
    await Promise.all(endpoints.map((ep) => this.deliver(ep.id, ep.url, decryptSecret(ep.secretEnc), body)));
  }

  /** Up to 3 attempts with 1 s and 4 s backoff; 5 s timeout each; redirects are not followed. */
  async deliver(endpointId: string, url: string, secret: string, body: string) {
    let status = 0;
    for (const [attempt, wait] of [[1, 0], [2, 1000], [3, 4000]] as const) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        await assertSafeWebhookUrl(url); // re-checked at send time: DNS may have changed since the endpoint was saved
        const t = Math.floor(Date.now() / 1000);
        const res = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
          headers: { "content-type": "application/json", "user-agent": "Zyva-Webhooks/1", "x-zyva-signature": `t=${t},v1=${signWebhook(secret, t, body)}`, "x-zyva-attempt": String(attempt) }, body });
        status = res.status;
        if (res.ok) break;
      } catch { status = 0; }
    }
    const ok = status >= 200 && status < 300;
    await this.db.client.webhookEndpoint.update({ where: { id: endpointId }, data: { lastStatus: status, ...(ok ? { lastDeliveredAt: new Date(), failureCount: 0 } : { failureCount: { increment: 1 } }) } }).catch(() => undefined);
    return { ok, status };
  }
}
