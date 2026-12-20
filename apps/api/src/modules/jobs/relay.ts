import { Inject, Injectable, Logger } from "@nestjs/common";
import { runAsSystem, type Prisma } from "@zyva/database";
import { DatabaseService } from "../core/database.service.js";
import type { Job } from "./jobs.js";
import { JOB_QUEUE } from "./tokens.js";
import type { QueueTransport } from "./transport.js";

/** Completed jobs are kept this long: SQS can still hold a copy for up to 14 days (DLQ retention). */
const KEEP_COMPLETED_DAYS = 14;

/**
 * Publishes outbox rows to the queue. Rows are locked with SKIP LOCKED, so several workers can run
 * relays side by side without publishing a row twice at the same time. A crash between publishing
 * and marking the row publishes it again later: the job handlers are idempotent.
 */
@Injectable()
export class OutboxRelay {
  private readonly log = new Logger("OutboxRelay");
  private lastCleanUp = 0;
  constructor(private readonly db: DatabaseService, @Inject(JOB_QUEUE) private readonly queue: QueueTransport) {}

  /** Publishes up to `limit` waiting jobs; returns how many were published. */
  publishBatch(limit = 50): Promise<number> {
    // System context: the outbox holds every organisation's jobs, and account emails belong to none.
    return runAsSystem(() => this.db.client.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; type: string; organisationId: string | null; payload: Prisma.JsonValue }>>`
        SELECT id, type, "organisationId", payload FROM "OutboxJob"
        WHERE "publishedAt" IS NULL ORDER BY "createdAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return 0;
      const ids = rows.map((r) => r.id);
      try {
        await this.queue.send(rows.map((r) => ({ id: r.id, type: r.type, organisationId: r.organisationId, payload: r.payload }) as Job));
      } catch (e) {
        const error = (e as Error).message.slice(0, 500);
        this.log.error({ msg: "publishing jobs failed; they stay in the outbox and are retried", jobs: ids.length, error });
        await tx.outboxJob.updateMany({ where: { id: { in: ids } }, data: { publishAttempts: { increment: 1 }, lastError: error } });
        return 0;
      }
      await tx.outboxJob.updateMany({ where: { id: { in: ids } }, data: { publishedAt: new Date() } });
      return rows.length;
    }, { timeout: 30_000 }));
  }

  /** Deletes completed jobs past their retention, at most once an hour. */
  async cleanUp(now = Date.now()) {
    if (now - this.lastCleanUp < 60 * 60 * 1000) return 0;
    this.lastCleanUp = now;
    const before = new Date(now - KEEP_COMPLETED_DAYS * 24 * 60 * 60 * 1000);
    const { count } = await runAsSystem(() => this.db.client.outboxJob.deleteMany({ where: { completedAt: { lt: before } } }));
    if (count) this.log.log({ msg: "removed completed jobs", count });
    return count;
  }

  /** Publishes until `signal` aborts; polls every `idleMs` when the outbox is empty. */
  async run(signal: AbortSignal, idleMs = 1000) {
    while (!signal.aborted) {
      let published = 0;
      try {
        published = await this.publishBatch();
        await this.cleanUp();
      } catch (e) {
        this.log.error({ msg: "outbox relay failed", error: (e as Error).message });
      }
      if (!published) await sleep(idleMs, signal);
    }
  }
}

export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});
