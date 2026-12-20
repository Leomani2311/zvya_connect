import { BeforeApplicationShutdown, Controller, Get, HttpCode, Injectable, Logger, OnApplicationShutdown, Res } from "@nestjs/common";
import { SkipThrottle } from "@nestjs/throttler";
import { closeDatabase, pingDatabase, rowLevelSecurityProblems } from "@zyva/database";
import type { Response } from "express";

/**
 * Process lifecycle: health probes and graceful shutdown.
 *
 * GET /api/v1/health/live   200 while the process runs (the container health check).
 * GET /api/v1/health/ready  200 only when the start-up checks passed, the database answers, the
 *                           row-level security check still passes, and no shutdown has begun;
 *                           otherwise 503 (the load balancer stops sending traffic).
 * Both are public, unthrottled, and answer only {"status": …}: no versions, hosts or reasons.
 *
 * Shutdown (main.ts calls app.enableShutdownHooks()): on SIGTERM readiness turns 503 at once, the
 * HTTP server stops accepting connections and lets requests in progress finish, then the database
 * pools are closed. A watchdog exits the process if that takes longer than SHUTDOWN_TIMEOUT_MS.
 */
const state = { startupChecksPassed: false, shuttingDown: false, ownsDatabase: false };
const RLS_RECHECK_MS = 5 * 60_000;
let rlsCheckedAt = 0;
let rlsOk = false;

/** main.ts: the start-up checks passed. `ownsDatabase` closes the shared pools on shutdown (never in tests). */
export function markStarted({ ownsDatabase }: { ownsDatabase: boolean }) {
  state.startupChecksPassed = true;
  state.ownsDatabase = ownsDatabase;
  rlsOk = true;
  rlsCheckedAt = Date.now();
}
export const isShuttingDown = () => state.shuttingDown;
/** Tests only: a fresh app in the same process starts out not shutting down. */
export function resetLifecycleForTests() { state.shuttingDown = false; state.startupChecksPassed = false; state.ownsDatabase = false; }

export async function readiness(): Promise<{ ready: boolean; reason?: string }> {
  if (state.shuttingDown) return { ready: false, reason: "shutting down" };
  if (!state.startupChecksPassed) return { ready: false, reason: "start-up checks have not passed" };
  if (!(await pingDatabase())) return { ready: false, reason: "database did not answer" };
  if (Date.now() - rlsCheckedAt > RLS_RECHECK_MS) {
    // The same rule as start-up: production fails on any problem, development only warns.
    const production = process.env.NODE_ENV === "production";
    const problems = await rowLevelSecurityProblems({ strict: production }).catch((e: Error) => [e.message]);
    rlsOk = !production || problems.length === 0;
    rlsCheckedAt = Date.now();
    if (problems.length) new Logger("Health")[production ? "error" : "warn"]({ msg: "row-level security check found problems", problems });
  }
  return rlsOk ? { ready: true } : { ready: false, reason: "row-level security check failed" };
}

@SkipThrottle()
@Controller("health")
export class HealthController {
  private readonly log = new Logger("Health");
  private lastReason: string | undefined;

  @Get("live")
  @HttpCode(200)
  live() { return { status: "ok" }; }

  @Get("ready")
  async ready(@Res({ passthrough: true }) response: Response) {
    const { ready, reason } = await readiness();
    if (reason !== this.lastReason) { if (reason) this.log.warn({ msg: "not ready", reason }); else this.log.log("ready"); this.lastReason = reason; }
    response.setHeader("Cache-Control", "no-store");
    response.status(ready ? 200 : 503);
    return { status: ready ? "ok" : "unavailable" };
  }
}

@Injectable()
export class ShutdownService implements BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly log = new Logger("Shutdown");

  beforeApplicationShutdown(signal?: string) {
    state.shuttingDown = true;
    if (!signal) return;
    this.log.log({ msg: "shutting down", signal });
    const timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 25_000);
    setTimeout(() => {
      this.log.error({ msg: "shutdown took too long; exiting", timeoutMs });
      process.exit(1);
    }, timeoutMs).unref();
  }

  async onApplicationShutdown(signal?: string) {
    if (!state.ownsDatabase) return;
    await closeDatabase();
    if (signal) this.log.log({ msg: "database connections closed" });
  }
}
