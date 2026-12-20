import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { LookupAddress } from "node:dns";
import type { Prisma } from "@zyva/database";
import { enqueue, RetryLater } from "../jobs/jobs.js";
import { DatabaseService } from "./database.service.js";
import { decryptSecret } from "./crypto.js";

export const WEBHOOK_EVENTS = ["lead.created", "lead.stage_changed", "customer.created", "appointment.created", "appointment.updated"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

// ---------- Which addresses a webhook may reach ----------

/** Every IPv4 range that is not the public internet (RFC 6890 special-purpose registry and multicast). */
const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
/** IPv6 ranges that are not plain public unicast, including every form that can embed an IPv4 address. */
const BLOCKED_V6: Array<[string, number]> = [
  ["::", 96],            // unspecified, loopback and IPv4-compatible (::a.b.c.d)
  ["::ffff:0:0", 96],    // IPv4-mapped (::ffff:127.0.0.1): never needed for a public endpoint
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], // NAT64
  ["100::", 64],         // discard
  ["2001::", 23],        // IETF protocol assignments, incl. Teredo 2001::/32
  ["2001:db8::", 32],    // documentation
  ["2002::", 16],        // 6to4
  ["fc00::", 7],         // unique local
  ["fe80::", 10],        // link-local
  ["fec0::", 10],        // site-local (deprecated)
  ["ff00::", 8],         // multicast
];
// Two lists: Node's BlockList also checks IPv4 addresses against IPv6 rules (as ::ffff:a.b.c.d),
// so the IPv4-mapped rule would otherwise match every IPv4 address.
const blockedV4 = new BlockList();
for (const [net, prefix] of BLOCKED_V4) blockedV4.addSubnet(net, prefix, "ipv4");
const blockedV6 = new BlockList();
for (const [net, prefix] of BLOCKED_V6) blockedV6.addSubnet(net, prefix, "ipv6");

/** The 8 groups of an IPv6 address as numbers (handles "::", a zone id and a trailing dotted IPv4 part). */
function ipv6Groups(ip: string): number[] {
  let text = ip.split("%")[0]!.toLowerCase();
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted[1]!.split(".").map(Number) as [number, number, number, number];
    text = text.slice(0, dotted.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes("::") ? text.split("::") as [string, string] : [text, undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((g) => parseInt(g || "0", 16));
}

/** True for any address that is not public internet unicast: loopback, private, link-local, CGNAT, reserved, multicast, and IPv6 forms embedding them. */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip.split("%")[0]!);
  if (family === 4) return blockedV4.check(ip, "ipv4");
  if (family !== 6) return true; // not an IP address at all: never treat as public
  const g = ipv6Groups(ip);
  return blockedV6.check(g.map((x) => x.toString(16)).join(":"), "ipv6");
}

type Resolve = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
const systemResolve: Resolve = (hostname) => lookup(hostname, { all: true });

/**
 * A DNS lookup for outgoing webhook connections that refuses private addresses. The connection is
 * made to exactly the addresses checked here, so a DNS answer that changes between the check and the
 * connection (DNS rebinding) cannot redirect a webhook to an internal service.
 */
export function createSafeLookup(resolve: Resolve = systemResolve): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then((addresses) => {
      if (!addresses.length) throw Object.assign(new Error(`${hostname} did not resolve`), { code: "ENOTFOUND" });
      const bad = addresses.find((a) => isPrivateAddress(a.address));
      if (bad) throw Object.assign(new Error(`${hostname} resolves to a non-public address`), { code: "EADDRNOTPUBLIC" });
      const wanted = options.family === 4 || options.family === 6 ? addresses.filter((a) => a.family === options.family) : addresses;
      if (!wanted.length) throw Object.assign(new Error(`${hostname} has no IPv${options.family} address`), { code: "ENOTFOUND" });
      if (options.all) (callback as unknown as (e: null, list: LookupAddress[]) => void)(null, wanted);
      else callback(null, wanted[0]!.address, wanted[0]!.family);
    }).catch((e: NodeJS.ErrnoException) => callback(e, "", 0));
  };
}

/**
 * Rejects URLs that could reach internal services (SSRF): HTTPS only in production and the
 * host must resolve to public addresses. In development, http://localhost is allowed for testing.
 * Checked when an endpoint is saved; the connection itself is checked again by createSafeLookup().
 */
export async function assertSafeWebhookUrl(raw: string, resolve: Resolve = systemResolve) {
  let url: URL;
  try { url = new URL(raw); } catch { throw new BadRequestException("Enter a full URL, e.g. https://example.com/hooks/zyva"); }
  if (url.username || url.password) throw new BadRequestException("URLs with credentials are not allowed");
  if (allowLocalDevelopment(url)) return url;
  if (url.protocol !== "https:") throw new BadRequestException("Webhook URLs must use https://");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await resolve(host).catch(() => [])).map((a) => a.address);
  if (!addresses.length) throw new BadRequestException("That host name could not be resolved");
  if (addresses.some(isPrivateAddress)) throw new BadRequestException("Webhook URLs must point to a public internet address");
  return url;
}

const allowLocalDevelopment = (url: URL) =>
  process.env.NODE_ENV !== "production" && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);

/**
 * POSTs a webhook. HTTPS to public addresses only (pinned through createSafeLookup), no redirects,
 * a 5-second limit for the whole exchange, and the response body is discarded. Returns the status.
 */
export function postWebhook(raw: string, headers: Record<string, string>, body: string, options: { resolve?: Resolve; timeoutMs?: number } = {}) {
  return new Promise<number>((resolvePromise, reject) => {
    let url: URL;
    try { url = new URL(raw); } catch { reject(new Error("invalid URL")); return; }
    const local = allowLocalDevelopment(url);
    if (!local && url.protocol !== "https:") { reject(new Error("webhook URLs must use https")); return; }
    if (url.username || url.password) { reject(new Error("URLs with credentials are not allowed")); return; }
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // An IP literal skips DNS (and so the lookup hook): check it here.
    if (!local && isIP(host) && isPrivateAddress(host)) { reject(Object.assign(new Error("non-public address"), { code: "EADDRNOTPUBLIC" })); return; }
    const request = (local ? httpRequest : httpsRequest)({
      protocol: url.protocol, hostname: host, port: url.port || undefined, path: `${url.pathname}${url.search}`, method: "POST", agent: false,
      headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
      ...(local ? {} : { lookup: createSafeLookup(options.resolve), servername: isIP(host) ? undefined : host }),
    }, (response) => {
      response.resume(); // the body is not needed; drain it so the socket closes
      response.on("end", () => resolvePromise(response.statusCode ?? 0));
      response.on("error", reject);
    });
    request.setTimeout(options.timeoutMs ?? 5000, () => request.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })));
    request.on("error", reject);
    request.end(body);
  });
}

export const newWebhookSecret = () => `whsec_${randomBytes(24).toString("base64url")}`;

/** Signature the receiver recomputes: HMAC-SHA256(secret, `${timestamp}.${body}`). */
export const signWebhook = (secret: string, timestamp: number, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

/** Delivery attempts per event and endpoint (one per job run) before it is recorded as failed. */
const maxAttempts = () => { const n = Number(process.env.WEBHOOK_MAX_ATTEMPTS ?? 5); return Number.isInteger(n) && n >= 1 && n <= 20 ? n : 5; };
/** Statuses worth trying again: the receiver may recover. Other 4xx answers and redirects will not change. */
const retryable = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

@Injectable()
export class WebhooksService {
  private readonly log = new Logger("Webhooks");
  constructor(private readonly db: DatabaseService) {}

  /**
   * Records an event for every active endpoint subscribed to it, as outbox jobs in the caller's
   * transaction: the event is sent only if the change commits, and is not lost if the process stops
   * right after. The worker delivers it (deliverJob). Call it with the transaction that makes the change.
   */
  async emit(tx: Prisma.TransactionClient, organisationId: string, event: WebhookEvent, data: Record<string, unknown>) {
    const endpoints = await tx.webhookEndpoint.findMany({ where: { organisationId, active: true, events: { has: event } }, select: { id: true } });
    if (!endpoints.length) return;
    const eventId = `evt_${randomBytes(12).toString("hex")}`;
    const body = JSON.stringify({ id: eventId, type: event, createdAt: new Date().toISOString(), organisationId, data });
    await enqueue(tx, endpoints.map((ep) => ({ type: "webhook.deliver" as const, organisationId, payload: { endpointId: ep.id, eventId, body } })));
  }

  /**
   * One delivery attempt from the worker. A receiver error worth retrying throws RetryLater, so the
   * queue tries again with backoff, up to WEBHOOK_MAX_ATTEMPTS; the event id stays the same, so
   * receivers can ignore a repeat. An endpoint switched off or deleted since the event is skipped.
   */
  async deliverJob(job: { endpointId: string; body: string }, attempt: number) {
    const ep = await this.db.client.webhookEndpoint.findFirst({ where: { id: job.endpointId, active: true } });
    if (!ep) return;
    const { status, refused } = await this.attempt(ep.url, decryptSecret("webhook-secret", ep.secretEnc), job.body, attempt);
    const ok = status >= 200 && status < 300;
    const final = ok || refused || !retryable(status) || attempt >= maxAttempts();
    if (ok || final) {
      await this.db.client.webhookEndpoint.update({ where: { id: ep.id }, data: { lastStatus: status, ...(ok ? { lastDeliveredAt: new Date(), failureCount: 0 } : { failureCount: { increment: 1 } }) } });
      if (!ok) this.log.warn({ msg: "webhook delivery failed; giving up", endpointId: ep.id, status, attempt });
      return;
    }
    await this.db.client.webhookEndpoint.update({ where: { id: ep.id }, data: { lastStatus: status } });
    throw new RetryLater(`webhook endpoint answered ${status || "with a network error"} (attempt ${attempt} of ${maxAttempts()})`);
  }

  /** One POST. Status 0 is a network error or timeout; `refused` means a non-public address (never retried). */
  private async attempt(url: string, secret: string, body: string, attempt: number): Promise<{ status: number; refused: boolean }> {
    try {
      const t = Math.floor(Date.now() / 1000);
      // The address is checked as the connection is made (see createSafeLookup), not beforehand.
      return { status: await postWebhook(url, { "content-type": "application/json", "user-agent": "Zyva-Webhooks/1", "x-zyva-signature": `t=${t},v1=${signWebhook(secret, t, body)}`, "x-zyva-attempt": String(attempt) }, body), refused: false };
    } catch (e) {
      return { status: 0, refused: (e as NodeJS.ErrnoException).code === "EADDRNOTPUBLIC" };
    }
  }

  /**
   * Immediate delivery for the "send test event" button: up to 3 attempts with 1 s and 4 s backoff;
   * redirects are not followed; non-public addresses are refused.
   */
  async deliver(endpointId: string, url: string, secret: string, body: string) {
    let status = 0;
    for (const [attempt, wait] of [[1, 0], [2, 1000], [3, 4000]] as const) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const result = await this.attempt(url, secret, body, attempt);
      status = result.status;
      if (result.refused || !retryable(status)) break;
    }
    const ok = status >= 200 && status < 300;
    await this.db.client.webhookEndpoint.update({ where: { id: endpointId }, data: { lastStatus: status, ...(ok ? { lastDeliveredAt: new Date(), failureCount: 0 } : { failureCount: { increment: 1 } }) } }).catch(() => undefined);
    return { ok, status };
  }
}
