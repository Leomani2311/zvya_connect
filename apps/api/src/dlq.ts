/**
 * Dead-letter queue administration, run as a one-off ECS task with the worker's settings:
 *
 *   node dist/dlq.js list [max]    show up to `max` (default 10) dead jobs and what the outbox knows about them
 *   node dist/dlq.js redrive       move every dead job back to the main queue (SQS message move task)
 *
 * Listing does not remove anything. A redriven job runs again from the start of its handler; the
 * handlers are idempotent, so work already done is not repeated. Fix the cause first.
 */
import "reflect-metadata";
import { prisma, runAsSystem, closeDatabase } from "@zyva/database";
import { createQueue } from "./modules/jobs/transport.js";

async function main() {
  const [command = "list", arg] = process.argv.slice(2);
  const queue = createQueue();
  if (command === "redrive") {
    console.log(await queue.redrive());
    return;
  }
  if (command !== "list") throw new Error(`Unknown command "${command}". Use: list [max] | redrive`);
  const dead = await queue.peek(Math.min(10, Number(arg ?? 10) || 10));
  if (!dead.length) { console.log("The dead-letter queue is empty."); return; }
  const ids = dead.flatMap((d) => (d.job ? [d.job.id] : []));
  // System context: an operator view across organisations. Payloads are not printed (they can hold contact data).
  const rows = await runAsSystem(() => prisma.outboxJob.findMany({ where: { id: { in: ids } }, select: { id: true, type: true, organisationId: true, createdAt: true, attempts: true, completedAt: true, lastError: true } }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const d of dead) {
    const row = d.job ? byId.get(d.job.id) : undefined;
    console.log(JSON.stringify({
      jobId: d.job?.id ?? null, type: row?.type ?? d.job?.type ?? "unreadable", organisationId: row?.organisationId ?? null,
      queuedAt: row?.createdAt ?? null, sentToQueueAt: d.sentAt, receives: d.receiveCount, attempts: row?.attempts ?? null,
      completed: Boolean(row?.completedAt), lastError: row?.lastError ?? (d.job ? "no outbox row" : "message is not a job"),
    }));
  }
}

main().catch((error: Error) => { console.error(error.message); process.exitCode = 1; }).finally(() => closeDatabase());
