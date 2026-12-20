import { randomUUID } from "node:crypto";
import {
  ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueAttributesCommand, ListMessageMoveTasksCommand, ReceiveMessageCommand,
  SendMessageBatchCommand, SQSClient, StartMessageMoveTaskCommand, type Message as SqsMessage,
} from "@aws-sdk/client-sqs";
import { JOB_TYPES, type Job } from "./jobs.js";

/** A job received from the queue, with the handle needed to delete it or change its visibility. */
export type Received = { job: Job; handle: string; receiveCount: number };

/** The queue as the worker and relay see it. SQS in production; MemoryQueue in tests and local development. */
export interface QueueTransport {
  readonly name: string;
  send(jobs: Job[]): Promise<void>;
  /** Waits up to `waitSeconds` for at most `max` jobs; each is hidden for `visibilitySeconds`. */
  receive(max: number, waitSeconds: number, visibilitySeconds: number): Promise<Received[]>;
  /** The job is done: remove it. */
  ack(message: Received): Promise<void>;
  /** Hide the job for `seconds` from now (0 = visible again at once). */
  setVisibility(message: Received, seconds: number): Promise<void>;
}

/** Dead-letter queue administration (scripts/dlq). */
export interface DeadLetters {
  /** Up to `max` dead jobs, without removing them (they become visible again after a few seconds). */
  peek(max: number): Promise<Array<{ job: Job | null; raw: string; receiveCount: number; sentAt: string | null }>>;
  /** Move every dead job back to the main queue. */
  redrive(): Promise<string>;
}

export function parseJob(raw: string): Job | null {
  try {
    const value = JSON.parse(raw) as Partial<Job>;
    if (typeof value.id !== "string" || !(JOB_TYPES as readonly string[]).includes(value.type as string)) return null;
    if (value.organisationId !== null && typeof value.organisationId !== "string") return null;
    if (!value.payload || typeof value.payload !== "object") return null;
    return value as Job;
  } catch { return null; }
}

// ---------- SQS ----------

export type SqsSettings = { queueUrl: string; deadLetterQueueUrl?: string; region?: string; endpoint?: string };

export class SqsQueue implements QueueTransport, DeadLetters {
  readonly name = "sqs";
  private readonly sqs: SQSClient;
  constructor(private readonly settings: SqsSettings) {
    this.sqs = new SQSClient({ region: settings.region ?? process.env.AWS_REGION ?? "ap-south-1", ...(settings.endpoint ? { endpoint: settings.endpoint } : {}) });
  }

  async send(jobs: Job[]) {
    for (let i = 0; i < jobs.length; i += 10) {
      const batch = jobs.slice(i, i + 10);
      const out = await this.sqs.send(new SendMessageBatchCommand({
        QueueUrl: this.settings.queueUrl,
        Entries: batch.map((job, n) => ({ Id: String(n), MessageBody: JSON.stringify(job), MessageAttributes: { type: { DataType: "String", StringValue: job.type } } })),
      }));
      if (out.Failed?.length) throw new Error(`SQS refused ${out.Failed.length} of ${batch.length} jobs: ${out.Failed[0]?.Code ?? ""} ${out.Failed[0]?.Message ?? ""}`.trim());
    }
  }

  async receive(max: number, waitSeconds: number, visibilitySeconds: number): Promise<Received[]> {
    const out = await this.sqs.send(new ReceiveMessageCommand({
      QueueUrl: this.settings.queueUrl, MaxNumberOfMessages: Math.min(10, max), WaitTimeSeconds: waitSeconds,
      VisibilityTimeout: visibilitySeconds, MessageSystemAttributeNames: ["ApproximateReceiveCount"],
    }));
    return (out.Messages ?? []).flatMap((m: SqsMessage) => {
      const job = parseJob(m.Body ?? "");
      const receiveCount = Number(m.Attributes?.ApproximateReceiveCount ?? 1);
      // An unreadable message is left alone: after maxReceiveCount deliveries SQS moves it to the DLQ.
      return job && m.ReceiptHandle ? [{ job, handle: m.ReceiptHandle, receiveCount }] : [];
    });
  }

  async ack(message: Received) {
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.settings.queueUrl, ReceiptHandle: message.handle }));
  }

  async setVisibility(message: Received, seconds: number) {
    await this.sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: this.settings.queueUrl, ReceiptHandle: message.handle, VisibilityTimeout: Math.max(0, Math.min(43_200, Math.round(seconds))) }));
  }

  private dlq() {
    if (!this.settings.deadLetterQueueUrl) throw new Error("Set JOBS_DLQ_URL to inspect or redrive the dead-letter queue");
    return this.settings.deadLetterQueueUrl;
  }

  async peek(max: number) {
    const out = await this.sqs.send(new ReceiveMessageCommand({
      QueueUrl: this.dlq(), MaxNumberOfMessages: Math.min(10, max), WaitTimeSeconds: 1, VisibilityTimeout: 5,
      MessageSystemAttributeNames: ["ApproximateReceiveCount", "SentTimestamp"],
    }));
    return (out.Messages ?? []).map((m) => ({
      job: parseJob(m.Body ?? ""), raw: (m.Body ?? "").slice(0, 2000), receiveCount: Number(m.Attributes?.ApproximateReceiveCount ?? 0),
      sentAt: m.Attributes?.SentTimestamp ? new Date(Number(m.Attributes.SentTimestamp)).toISOString() : null,
    }));
  }

  /** SQS's own redrive: moves everything in the DLQ back to the queue it came from. */
  async redrive() {
    const arn = await this.queueArn(this.dlq());
    const running = await this.sqs.send(new ListMessageMoveTasksCommand({ SourceArn: arn, MaxResults: 1 }));
    if (running.Results?.[0]?.Status === "RUNNING") return `A redrive is already running (${running.Results[0].ApproximateNumberOfMessagesMoved ?? 0} moved so far)`;
    const task = await this.sqs.send(new StartMessageMoveTaskCommand({ SourceArn: arn }));
    return `Redrive started (task ${task.TaskHandle ?? "?"})`;
  }

  private async queueArn(url: string) {
    const out = await this.sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["QueueArn"] }));
    const arn = out.Attributes?.QueueArn;
    if (!arn) throw new Error("Could not read the dead-letter queue ARN");
    return arn;
  }
}

// ---------- In memory ----------

type Stored = { job: Job; raw: string; receiveCount: number; visibleAt: number; handle: string | null; sentAt: number };

/**
 * An in-process queue with SQS's delivery rules: a received message is hidden for the visibility
 * timeout and comes back unless deleted, the receive count goes up on every delivery, and a message
 * received more than `maxReceiveCount` times moves to the dead-letter queue. Used by the tests and
 * by local development (QUEUE_DRIVER=memory, where the relay and the worker share one process).
 */
export class MemoryQueue implements QueueTransport, DeadLetters {
  readonly name = "memory";
  readonly messages: Stored[] = [];
  readonly dead: Stored[] = [];
  private waiters: Array<() => void> = [];
  constructor(readonly maxReceiveCount = 8, private readonly now: () => number = Date.now) {}

  async send(jobs: Job[]) {
    for (const job of jobs) this.messages.push({ job, raw: JSON.stringify(job), receiveCount: 0, visibleAt: 0, handle: null, sentAt: this.now() });
    this.wake();
  }

  async receive(max: number, waitSeconds: number, visibilitySeconds: number): Promise<Received[]> {
    const deadline = this.now() + waitSeconds * 1000;
    for (;;) {
      const out: Received[] = [];
      for (const m of [...this.messages]) {
        if (out.length >= max) break;
        if (m.visibleAt > this.now()) continue;
        if (m.receiveCount >= this.maxReceiveCount) { // SQS moves it on the delivery after the last allowed one
          this.messages.splice(this.messages.indexOf(m), 1);
          this.dead.push({ ...m, handle: null });
          continue;
        }
        m.receiveCount++;
        m.visibleAt = this.now() + visibilitySeconds * 1000;
        m.handle = randomUUID(); // a new receipt handle per delivery, as in SQS
        out.push({ job: m.job, handle: m.handle, receiveCount: m.receiveCount });
      }
      if (out.length || this.now() >= deadline) return out;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(200, Math.max(1, deadline - this.now())));
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  private find(message: Received) { return this.messages.find((m) => m.handle === message.handle); }

  async ack(message: Received) {
    const m = this.find(message);
    if (m) this.messages.splice(this.messages.indexOf(m), 1);
  }

  async setVisibility(message: Received, seconds: number) {
    const m = this.find(message);
    if (!m) throw new Error("receipt handle is no longer valid");
    m.visibleAt = this.now() + seconds * 1000;
    if (seconds === 0) this.wake();
  }

  async peek(max: number) {
    return this.dead.slice(0, max).map((m) => ({ job: m.job, raw: m.raw, receiveCount: m.receiveCount, sentAt: new Date(m.sentAt).toISOString() }));
  }

  async redrive() {
    const moved = this.dead.splice(0);
    for (const m of moved) this.messages.push({ ...m, receiveCount: 0, visibleAt: 0, handle: null });
    this.wake();
    return `Moved ${moved.length} job(s) back to the queue`;
  }

  private wake() { const w = this.waiters.splice(0); for (const fn of w) fn(); }
}

/**
 * QUEUE_DRIVER=sqs (default in production) needs JOBS_QUEUE_URL (and JOBS_DLQ_URL for the DLQ
 * script). QUEUE_DRIVER=memory keeps jobs inside the worker process: development only.
 */
export function createQueue(env: NodeJS.ProcessEnv = process.env): QueueTransport & DeadLetters {
  const driver = env.QUEUE_DRIVER ?? (env.NODE_ENV === "production" ? "sqs" : "memory");
  if (driver === "memory") {
    if (env.NODE_ENV === "production") throw new Error("QUEUE_DRIVER=memory loses jobs on restart and is not allowed in production");
    return new MemoryQueue(Number(env.JOBS_MAX_RECEIVE_COUNT ?? 8));
  }
  if (driver !== "sqs") throw new Error(`Unknown QUEUE_DRIVER "${driver}" (use sqs or memory)`);
  if (!env.JOBS_QUEUE_URL) throw new Error("JOBS_QUEUE_URL is required when QUEUE_DRIVER=sqs");
  return new SqsQueue({ queueUrl: env.JOBS_QUEUE_URL, deadLetterQueueUrl: env.JOBS_DLQ_URL || undefined, endpoint: env.SQS_ENDPOINT || undefined });
}
