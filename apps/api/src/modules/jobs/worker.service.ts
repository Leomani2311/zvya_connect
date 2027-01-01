import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsSystem, runForTenant, runWithDbContext, type Prisma } from "@zyva/database";
import { DatabaseService } from "../core/database.service.js";
import { WebhooksService } from "../core/webhooks.service.js";
import { MessagingService } from "../messaging/messaging.service.js";
import { EmailJobs } from "./email-jobs.js";
import { RetryLater, YIELDED, type Job, type JobContext, type JobPayloads, type JobType } from "./jobs.js";
import { sleep } from "./relay.js";
import { JOB_QUEUE, WORKER_OPTIONS } from "./tokens.js";
import type { QueueTransport, Received } from "./transport.js";

export type WorkerOptions = {
  /** Jobs run at the same time in this process. */
  concurrency: number;
  /** How long a received job stays hidden (and claimed); renewed every third of it while the job runs. */
  visibilitySeconds: number;
  /** Long-poll wait for SQS. */
  waitSeconds: number;
  /** Delay before a failed job is tried again. */
  retryDelaySeconds: (receiveCount: number) => number;
  /** Rewritten every 15 s while the worker runs, for the container health check. Empty to disable. */
  heartbeatFile: string;
};

export function workerOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): WorkerOptions {
  const int = (name: string, fallback: number, min: number, max: number) => {
    const v = Number(env[name] ?? fallback);
    return Number.isInteger(v) && v >= min && v <= max ? v : fallback;
  };
  return {
    concurrency: int("JOBS_CONCURRENCY", 4, 1, 32),
    visibilitySeconds: int("JOBS_VISIBILITY_SECONDS", 60, 10, 43_200),
    waitSeconds: 20,
    // 30 s, 1, 2, 4, 8 min, then every 15 min.
    retryDelaySeconds: (n) => Math.min(900, 30 * 2 ** Math.max(0, n - 1)),
    heartbeatFile: env.WORKER_HEARTBEAT_FILE ?? join(tmpdir(), "zyva-worker-alive"),
  };
}

type Claim = { state: "claimed"; job: Job } | { state: "done" | "busy" | "missing" };

/**
 * Receives jobs and runs them. For each job:
 * 1. Claim the OutboxJob row (a lease, renewed while the job runs). The type, organisation and
 *    payload come from that row, never from the queue message, so a forged or altered SQS message
 *    cannot choose a tenant or an action. A row already completed is acknowledged and skipped.
 * 2. Run the handler inside the job's organisation (runForTenant), so row-level security applies.
 * 3. Success: mark the row completed, then delete the queue message. Failure: release the claim and
 *    let the message come back after a backoff; after the queue's maxReceiveCount it moves to the DLQ.
 *
 * On shutdown no new jobs are received, running jobs finish, and a campaign stops after its current
 * message and goes back on the queue at once for the next worker to resume.
 */
@Injectable()
export class JobWorker {
  private readonly log = new Logger("JobWorker");
  private readonly stopping = new AbortController();
  private loops: Promise<void>[] = [];
  private readonly options: WorkerOptions;
  private readonly handlers: { [T in JobType]: (job: Job<T>, ctx: JobContext) => Promise<void | typeof YIELDED> };
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly renewals = new Set<NodeJS.Timeout>();
  readonly stats = { completed: 0, failed: 0, skipped: 0, yielded: 0 };

  constructor(
    private readonly db: DatabaseService,
    @Inject(JOB_QUEUE) private readonly queue: QueueTransport,
    private readonly messaging: MessagingService,
    private readonly webhooks: WebhooksService,
    private readonly emails: EmailJobs,
    @Optional() @Inject(WORKER_OPTIONS) options?: Partial<WorkerOptions>,
  ) {
    this.options = { ...workerOptionsFromEnv(), ...options };
    this.handlers = {
      "message.send": (job) => this.messaging.sendQueuedMessage(job.payload.messageId),
      "campaign.run": (job, ctx) => this.messaging.runCampaign(job.payload.campaignId, ctx),
      "webhook.deliver": (job, ctx) => this.webhooks.deliverJob(job.payload, ctx.receiveCount),
      "email.account": (job) => this.emails.account(job.payload),
      "email.invitation": (job) => this.emails.invitation(job.organisationId!, job.payload),
      "email.platform_invitation": (job) => this.emails.platformInvitation(job.payload),
      "email.billing_reminder": (job) => this.emails.billingReminder(job.payload),
    };
  }

  get signal() { return this.stopping.signal; }

  start() {
    if (this.loops.length) return;
    this.log.log({ msg: "worker started", queue: this.queue.name, concurrency: this.options.concurrency });
    this.loops = Array.from({ length: this.options.concurrency }, () => this.loop());
    // Liveness for the container health check: proves the event loop runs, even while every job
    // slot is busy with a long campaign.
    if (this.options.heartbeatFile) {
      void this.heartbeat();
      this.heartbeatTimer = setInterval(() => void this.heartbeat(), 15_000);
      this.heartbeatTimer.unref();
    }
  }

  /** Stops receiving and waits for running jobs (the shutdown watchdog bounds the wait). */
  async stop() {
    this.stopping.abort();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    await Promise.all(this.loops);
    this.loops = [];
  }

  private async loop() {
    while (!this.stopping.signal.aborted) {
      let received: Received[] = [];
      try {
        received = await this.queue.receive(1, this.options.waitSeconds, this.options.visibilitySeconds);
      } catch (e) {
        this.log.error({ msg: "receiving jobs failed", error: (e as Error).message });
        await sleep(5000, this.stopping.signal);
        continue;
      }
      for (const message of received) await this.process(message);
    }
  }

  private async heartbeat() {
    await writeFile(this.options.heartbeatFile, String(Date.now())).catch((e) => this.log.warn({ msg: "could not write the heartbeat file", error: (e as Error).message }));
  }

  /** Runs one received job to the end (exported for tests through processNext). */
  async process(message: Received) {
    const started = Date.now();
    const meta = { jobId: message.job.id, receiveCount: message.receiveCount };
    let claim: Claim;
    try {
      claim = await this.claim(message.job.id);
    } catch (e) {
      this.log.error({ msg: "could not claim job", ...meta, error: (e as Error).message });
      await this.queue.setVisibility(message, this.options.retryDelaySeconds(message.receiveCount)).catch(() => undefined);
      return;
    }
    if (claim.state === "done" || claim.state === "missing") {
      if (claim.state === "missing") this.log.warn({ msg: "job has no outbox row (expired or not ours); discarded", ...meta });
      this.stats.skipped++;
      await this.queue.ack(message);
      return;
    }
    if (claim.state !== "claimed") {
      // Another copy of this job is running elsewhere. Look again once its lease could have run out.
      await this.queue.setVisibility(message, this.options.visibilitySeconds);
      return;
    }
    const job = claim.job;
    const fields = { ...meta, type: job.type, organisationId: job.organisationId };

    const extend = async (seconds: number) => {
      await this.queue.setVisibility(message, seconds);
      await runAsSystem(() => this.db.client.$executeRaw`
        UPDATE "OutboxJob" SET "leaseUntil" = now() + make_interval(secs => ${seconds}) WHERE id = ${job.id}::uuid AND "completedAt" IS NULL`);
    };
    const renewEvery = Math.max(1000, (this.options.visibilitySeconds * 1000) / 3);
    const renewal = setInterval(() => { extend(this.options.visibilitySeconds).catch((e) => this.log.warn({ msg: "could not extend job", ...fields, error: (e as Error).message })); }, renewEvery);
    this.renewals.add(renewal);

    try {
      const ctx: JobContext = { receiveCount: message.receiveCount, signal: this.stopping.signal, extend };
      const handler = this.handlers[job.type as JobType] as ((j: Job, c: JobContext) => Promise<void | typeof YIELDED>) | undefined;
      if (!handler) throw new Error(`no handler for job type ${job.type}`);
      const run = () => handler(job, ctx);
      const result = job.organisationId ? await runForTenant(job.organisationId, run) : await runWithDbContext({}, run);
      clearInterval(renewal); this.renewals.delete(renewal);
      if (result === YIELDED) {
        this.stats.yielded++;
        await this.release(job.id, null);
        await this.queue.setVisibility(message, 0);
        this.log.log({ msg: "job yielded for shutdown; back on the queue", ...fields });
        return;
      }
      await runAsSystem(() => this.db.client.outboxJob.update({ where: { id: job.id }, data: { completedAt: new Date(), leaseUntil: null, lastError: null } }));
      await this.queue.ack(message);
      this.stats.completed++;
      this.log.log({ msg: "job completed", ...fields, durationMs: Date.now() - started });
    } catch (e) {
      clearInterval(renewal); this.renewals.delete(renewal);
      this.stats.failed++;
      const error = e as Error;
      const delay = e instanceof RetryLater && e.delaySeconds !== undefined ? e.delaySeconds : this.options.retryDelaySeconds(message.receiveCount);
      const level = e instanceof RetryLater ? "warn" : "error";
      this.log[level]({ msg: "job failed; will retry", ...fields, retryInSeconds: delay, error: error.message, ...(level === "error" ? { stack: error.stack } : {}) });
      await this.release(job.id, error.message).catch(() => undefined);
      await this.queue.setVisibility(message, delay).catch(() => undefined);
    }
  }

  /** Tests only: stop renewing every claim, as a killed process would, so its jobs can be taken over. */
  simulateCrashForTests() {
    for (const timer of this.renewals) clearInterval(timer);
    this.renewals.clear();
  }

  /** Receives and runs whatever is available now (tests). */
  async processNext(max = 10) {
    const received = await this.queue.receive(max, 0, this.options.visibilitySeconds);
    for (const message of received) await this.process(message);
    return received.length;
  }

  private claim(jobId: string): Promise<Claim> {
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return Promise.resolve({ state: "missing" });
    // System context: the claim must find the row whatever its organisation; the handler then runs in that organisation.
    return runAsSystem(async () => {
      const rows = await this.db.client.$queryRaw<Array<{ id: string; type: JobType; organisationId: string | null; payload: Prisma.JsonValue }>>`
        UPDATE "OutboxJob" SET "leaseUntil" = now() + make_interval(secs => ${this.options.visibilitySeconds}), attempts = attempts + 1
        WHERE id = ${jobId}::uuid AND "completedAt" IS NULL AND ("leaseUntil" IS NULL OR "leaseUntil" < now())
        RETURNING id, type, "organisationId", payload`;
      const row = rows[0];
      if (row) return { state: "claimed", job: { id: row.id, type: row.type, organisationId: row.organisationId, payload: row.payload as JobPayloads[JobType] } as Job };
      const existing = await this.db.client.outboxJob.findUnique({ where: { id: jobId }, select: { completedAt: true } });
      return { state: !existing ? "missing" : existing.completedAt ? "done" : "busy" };
    });
  }

  private release(jobId: string, error: string | null) {
    return runAsSystem(() => this.db.client.outboxJob.update({ where: { id: jobId }, data: { leaseUntil: null, ...(error ? { lastError: error.slice(0, 500) } : {}) } }));
  }
}
