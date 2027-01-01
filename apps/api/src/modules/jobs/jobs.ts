import { randomUUID } from "node:crypto";
import type { Prisma } from "@zyva/database";
import { encryptSecret } from "../core/crypto.js";

/**
 * Background jobs. Each job is first written to the OutboxJob table in the same database
 * transaction as the change that needs it (so a rolled-back change never sends anything, and a
 * committed one is never lost), then published to SQS by the worker's relay (relay.ts) and run by
 * the worker (worker.service.ts).
 *
 * Delivery is at least once (the relay and SQS can both deliver twice), so every handler must be
 * idempotent. The worker also holds a claim on the OutboxJob row while a job runs and marks it
 * completed, so a second copy of a finished job is skipped.
 */
export const JOB_TYPES = ["message.send", "campaign.run", "webhook.deliver", "email.account", "email.invitation", "email.platform_invitation", "email.billing_reminder"] as const;
export type JobType = (typeof JOB_TYPES)[number];

export type JobPayloads = {
  /** A 1:1 message already stored as QUEUED. */
  "message.send": { messageId: string };
  /** A campaign stored as SENDING. */
  "campaign.run": { campaignId: string };
  /** One event to one endpoint; `body` is fixed when the event happens, so retries send the same event id. */
  "webhook.deliver": { endpointId: string; eventId: string; body: string };
  /** Verification or password-reset email. The token is encrypted (it is a credential until used). */
  "email.account": { kind: "verify" | "reset"; userId: string; tokenEnc: string };
  "email.invitation": { membershipId: string; tokenEnc: string };
  /** Invitation to the platform admin team (no organisation). */
  "email.platform_invitation": { invitationId: string; tokenEnc: string };
  /** A paid subscription's period ends in a week or a day, or has ended (grace). Queued by the sweeper. */
  "email.billing_reminder": { subscriptionId: string; periodEnd: string; stage: "week" | "day" | "grace" };
};

export type Job<T extends JobType = JobType> = { id: string; type: T; organisationId: string | null; payload: JobPayloads[T] };
export type NewJob = { [T in JobType]: { type: T; organisationId: string | null; payload: JobPayloads[T]; id?: string } }[JobType];

/** Anything that can insert OutboxJob rows: a transaction client (normally) or the Prisma client. */
type OutboxWriter = { outboxJob: { createMany: (args: { data: Prisma.OutboxJobCreateManyInput[] }) => Promise<unknown> } };

/**
 * Adds jobs to the outbox. Pass the transaction that makes the change, so the jobs commit with it.
 * Uses createMany because it inserts without RETURNING: row-level security lets any context add an
 * account-email job (no organisation), but only the worker may read one back.
 */
export async function enqueue(tx: OutboxWriter, jobs: NewJob[]) {
  if (!jobs.length) return [];
  const rows = jobs.map((job) => ({ id: job.id ?? randomUUID(), organisationId: job.organisationId, type: job.type, payload: job.payload as Prisma.InputJsonValue }));
  await tx.outboxJob.createMany({ data: rows });
  return rows.map((r) => r.id);
}

/** Thrown by a handler for a failure worth retrying later (provider 5xx, timeout, rate limit). */
export class RetryLater extends Error {
  constructor(message: string, readonly delaySeconds?: number) { super(message); }
}

/** Returned by a long handler that stopped early (shutdown): the job goes back on the queue at once. */
export const YIELDED = Symbol("yielded");

/** What the worker gives a handler. */
export type JobContext = {
  /** 1 on the first delivery of this SQS message. */
  receiveCount: number;
  /** Aborted when the worker is shutting down: long handlers stop at a safe point and return YIELDED. */
  signal: AbortSignal;
  /** Keeps the job claimed (SQS visibility and the OutboxJob lease) for `seconds` more. */
  extend: (seconds: number) => Promise<void>;
};

/** Encrypts a one-time token for a job payload (it would otherwise sit readable in the outbox and in SQS). */
export const sealToken = (token: string) => encryptSecret("job-token", token);
