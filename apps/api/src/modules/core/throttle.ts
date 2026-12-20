import { Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";
import { isIP } from "node:net";
import type { Request } from "express";

/**
 * Requests per minute per client on routes without their own @Throttle limit. Limits are kept in
 * memory, per API process: right for one API container; with several, each allows this much
 * (move the storage to Redis before scaling out; docs/DEPLOYMENT.md).
 */
export const DEFAULT_REQUESTS_PER_MINUTE = () => Math.max(1, Number(process.env.RATE_LIMIT_PER_MINUTE ?? 600) || 600);

/**
 * The client's IP address, as far as it can be trusted:
 * - CLIENT_IP_HEADER (e.g. "cloudfront-viewer-address"): set only when the API is reachable solely
 *   through that proxy, which then overwrites the header; its "ip:port" value is used.
 * - Otherwise Express's req.ip, which honours TRUSTED_PROXY_HOPS (app.ts): with N trusted hops the
 *   address N entries from the right of X-Forwarded-For, so entries a client adds on the left are ignored.
 */
export function clientIp(request: Request) {
  const header = process.env.CLIENT_IP_HEADER?.toLowerCase();
  const raw = header ? request.get(header) : undefined;
  if (raw) {
    const value = raw.split(",")[0]!.trim();
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
    if (bracketed && isIP(bracketed[1]!)) return bracketed[1]!;
    if (isIP(value)) return value;
    const withoutPort = value.replace(/:\d+$/, "");
    if (isIP(withoutPort)) return withoutPort;
  }
  return request.ip ?? request.socket.remoteAddress ?? "unknown";
}

/** Applied to every route (APP_GUARD in AppModule). */
@Injectable()
export class ClientThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(request: Record<string, unknown>) {
    return clientIp(request as unknown as Request);
  }
}
