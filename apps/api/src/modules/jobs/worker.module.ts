import { SubscriptionSweeper } from "../core/subscription-lifecycle.js";
import { reconcilePendingRefunds } from "../billing/refunds.js";
import { queueRenewalReminders, switchDueRenewals } from "../billing/orders.js";
import { Inject, Injectable, Logger, Module, type BeforeApplicationShutdown } from "@nestjs/common";
import { EmailService } from "../auth/email.service.js";
import { CoreModule } from "../core/core.module.js";
import { ShutdownService } from "../core/lifecycle.js";
import { MessagingService } from "../messaging/messaging.service.js";
import { sendDueFeedback } from "../feedback/feedback.js";
import { EmailJobs } from "./email-jobs.js";
import { OutboxRelay } from "./relay.js";
import { JOB_QUEUE } from "./tokens.js";
import { createQueue } from "./transport.js";
import { JobWorker } from "./worker.service.js";

/** Runs the relay and the job loops, and stops both on shutdown before the database pools close. */
@Injectable()
export class WorkerRunner implements BeforeApplicationShutdown {
  private readonly log = new Logger("WorkerRunner");
  private readonly relayStop = new AbortController();
  private relay: Promise<void> | null = null;
  /** Subscriptions whose period has ended move on (trials expire), renewals switch items, reminders are
   *  queued; all safe with several workers. */
  private readonly sweeper: SubscriptionSweeper;
  constructor(private readonly worker: JobWorker, private readonly outbox: OutboxRelay, @Inject(JOB_QUEUE) private readonly queue: { name: string }, messaging: MessagingService) {
    this.sweeper = new SubscriptionSweeper(5 * 60_000, [
      { name: "renewal switches", run: () => switchDueRenewals() },
      { name: "renewal reminders", run: () => queueRenewalReminders() },
      { name: "refund checks", run: () => reconcilePendingRefunds() },
      // Customer feedback emails whose delay after a close has passed.
      { name: "feedback requests", run: () => sendDueFeedback(messaging) },
    ]);
  }

  start() {
    this.relay = this.outbox.run(this.relayStop.signal);
    this.worker.start();
    this.sweeper.start();
  }

  async beforeApplicationShutdown(signal?: string) {
    this.log.log({ msg: "stopping: no new jobs; waiting for running jobs", signal, queue: this.queue.name });
    this.relayStop.abort();
    await Promise.all([this.worker.stop(), this.relay, this.sweeper.stop()]);
    this.log.log({ msg: "worker stopped", ...this.worker.stats });
  }
}

/** The worker process (src/worker.ts): no HTTP server, only the services jobs need. */
@Module({
  imports: [CoreModule],
  providers: [
    { provide: JOB_QUEUE, useFactory: () => createQueue() },
    EmailService, EmailJobs, MessagingService, OutboxRelay, JobWorker, WorkerRunner, ShutdownService,
  ],
})
export class WorkerModule {}
