# Background worker

Slow or external work no longer runs inside API requests. The API records what has to happen, and
a separate worker process does it:
- campaign sending;
- 1:1 messages (email, SMS, WhatsApp);
- outgoing webhooks;
- verification, password-reset and invitation emails.

The worker is the same Docker image as the API, started with a different command:

```bash
node dist/worker.js        # the worker
node dist/dlq.js list      # dead-letter queue: inspect
node dist/dlq.js redrive   # dead-letter queue: send everything back to the main queue
```

Locally, run `pnpm dev:worker` in a second terminal next to `pnpm dev`. Without it, messages stay
"queued" and webhooks are not delivered.

## How a job travels

```
API request ──(same DB transaction as the change)──▶ OutboxJob row
                                                        │ relay (in the worker), every second
                                                        ▼
                                             SQS queue "zyva-jobs" ──(after maxReceiveCount)──▶ "zyva-jobs-dlq"
                                                        │
                                                        ▼
                                  worker: claim row ▶ run handler in the tenant ▶ mark completed ▶ delete message
```

1. **Outbox.** The API writes an `OutboxJob` row in the same transaction as the change: the customer
   insert, the campaign, the reset token. If the change rolls back, there is no job. If the process
   dies right after the commit, the job is still there.
2. **Relay.** A loop in the worker reads unpublished rows with `FOR UPDATE SKIP LOCKED` (so several
   workers can run side by side), sends them to SQS in batches of 10, and marks them published.
3. **Worker.** It long-polls SQS and runs up to `JOBS_CONCURRENCY` jobs at once. For each job it:
   1. **Claims the `OutboxJob` row** with a lease, renewed while the job runs. The job's type,
      organisation and payload are read from that row, never from the SQS message. A forged or
      altered message cannot choose a tenant or an action. An unknown id is discarded.
   2. **Runs the handler inside `runForTenant(organisationId)`**, so row-level security applies to
      everything it touches. Account emails belong to no organisation and run with no tenant.
   3. **On success:** marks the row completed, then deletes the SQS message.
   4. **On failure:** logs the job id, type, organisation, attempt and error as one JSON line,
      releases the claim, and hides the message for a backoff (30 s, 1, 2, 4, 8 min, then every
      15 min). After `maxReceiveCount` deliveries, SQS moves it to the DLQ.

## Every job is idempotent

SQS standard queues and the relay both deliver **at least once**, so any job can arrive twice, or
twice at the same time. Each handler is safe to repeat:

| Job | What makes a repeat harmless |
|---|---|
| any | The `OutboxJob` claim: a second copy arriving while the first runs waits; one arriving after it finished is deleted unrun. |
| `message.send` | The message must still be `QUEUED`. Just before calling the provider the worker sets `sendStartedAt`, in one conditional update. A message that already has `sendStartedAt` was interrupted mid-send: it is marked **FAILED, not sent again**. The provider may already have delivered it, and a duplicate text to a patient is worse than a missing one. |
| `campaign.run` | A **campaign lease** (`leaseOwner`, `leaseUntil`, renewed after every batch of 50): only one worker sends a campaign. The recipient list is written once, as one `QUEUED` message per customer. A unique index on (organisation, campaign, customer) means nobody can get two messages from one campaign. A worker that dies is replaced once its lease lapses, and the new one continues with the messages still `QUEUED`. A finished campaign's job does nothing. |
| `webhook.deliver` | The event id (`evt_…`) is fixed when the event happens and is the same on every attempt; receivers drop repeats by id. Attempts are numbered in `X-Zyva-Attempt`. |
| `email.account`, `email.invitation` | Sent only while the link in it can still be used (token not replaced, used or expired). The token is encrypted in the payload. An email can be sent twice if the worker dies between SES accepting it and the row being marked completed; that is accepted for account emails. |

**Campaign states:**
- `SENDING`: the recipient list is not yet fixed.
- `SENDING` with `recipientsReadyAt` set: one `QUEUED` message per recipient.
- `SENT`: final.

There is no cap on audience size: the list is written and previewed 1,000 customers at a time, and
`capped` in the preview response is always `false`.

**Consent is checked at send time.** The worker reads the customer's latest consent and the
channel settings for each batch, just before sending. Consent withdrawn after a campaign started is
respected, and so is a deleted customer or a channel switched off. The API also checks consent when
a message is queued, so a blocked message is reported at once.

## Subscription sweep

Besides queued jobs, each worker checks every 5 minutes for subscriptions whose period has ended,
and moves them on: trials and complimentary subscriptions expire, those set to end are cancelled,
and paid ones become past due (`core/subscription-lifecycle.ts`). Each change is a guarded update,
so several workers can run the sweep at once. Features and limits don't depend on it: a period
that has run out already counts as lapsed.

The same sweep, in this order:

1. **Renewal switches** (`billing/orders.ts` `switchDueRenewals`): a renewal paid with a different
   plan, extras or billing period switches the subscription's items when the new period starts.
   Each order is locked and marked `switchedAt`, so it is done once.
2. The period-end moves above. Paid subscriptions become past due and keep working for 7 days.
3. **Renewal reminders** (`queueRenewalReminders`): for paid subscriptions, an
   `email.billing_reminder` job a week before the period ends, the day before, and once in the grace
   week, to members who manage billing. The job id is derived from the subscription, period end and
   stage, so each is queued once; completed jobs are kept 14 days, longer than any stage. The
   handler skips a reminder that no longer applies (renewed, cancelled, ended). Nothing is queued
   while `EMAIL_FROM` is unset.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `QUEUE_DRIVER` | `sqs` in production, `memory` otherwise | `memory` keeps jobs inside the worker process; it is refused in production |
| `JOBS_QUEUE_URL` | none | SQS queue URL (required with `sqs`) |
| `JOBS_DLQ_URL` | none | DLQ URL, for `dlq.js` |
| `JOBS_CONCURRENCY` | 4 | Jobs run at once per worker |
| `JOBS_VISIBILITY_SECONDS` | 60 | Visibility timeout and claim length; renewed every 20 s while a job runs |
| `WEBHOOK_MAX_ATTEMPTS` | 5 | Webhook attempts before giving up (recorded on the endpoint, not dead-lettered) |
| `CAMPAIGN_SEND_GAP_MS` | 100 | Pause after each campaign message, about 10 messages a second per campaign |
| `CAMPAIGN_LEASE_SECONDS` | 120 | How long a campaign stays locked to a worker without renewal |
| `WORKER_HEARTBEAT_FILE` | `<tmp>/zyva-worker-alive` | Rewritten every 15 s, for the container health check |

The worker also needs `DATABASE_URL`, `DATABASE_SYSTEM_URL`, `ENCRYPTION_KEY`, `EMAIL_FROM`,
`AWS_REGION` and `WEB_ORIGIN` (used in email links), the same as the API. It refuses to start
without the encryption key, or when the database role checks fail.

### SQS settings (`infra/terraform/modules/queues`)

| Queue | Setting |
|---|---|
| `zyva-jobs` (standard) | visibility timeout 60 s; message retention 4 days; long polling (`ReceiveMessageWaitTimeSeconds` 20); SSE with SQS-managed keys; redrive policy to the DLQ with **`maxReceiveCount` 8** |
| `zyva-jobs-dlq` (standard) | retention 14 days; redrive-allow policy for `zyva-jobs` only; CloudWatch alarm when `ApproximateNumberOfMessagesVisible` > 0 (Phase 7) |

- **Why `maxReceiveCount` 8.** Webhooks give up by themselves after `WEBHOOK_MAX_ATTEMPTS` (5), so
  a customer's broken endpoint does not fill the DLQ. The DLQ holds jobs that fail for unexpected
  reasons: a bug, or the database unreachable for about an hour across 8 attempts with backoff.
- **Visibility.** The visibility timeout is not the maximum job time. A campaign can run for many
  minutes; the worker renews the message's visibility and its claim every 20 s while the job runs.

**IAM.**
- The worker's task role needs `sqs:ReceiveMessage`, `sqs:DeleteMessage`,
  `sqs:ChangeMessageVisibility`, `sqs:SendMessage` and `sqs:GetQueueAttributes` on `zyva-jobs`. It
  also needs `ses:SendEmail`.
- The DLQ task needs `sqs:ReceiveMessage` and `sqs:GetQueueAttributes` on the DLQ, plus
  `sqs:StartMessageMoveTask` and `sqs:ListMessageMoveTasks` (and `sqs:SendMessage` on `zyva-jobs`)
  for redrive.
- The API itself needs no SQS access: it only writes to the outbox table.

## Dead-letter queue

```bash
node dist/dlq.js list 10   # one JSON line per dead job: id, type, organisation, attempts, last error
node dist/dlq.js redrive   # SQS message move task: everything back to zyva-jobs
```

Run these as one-off ECS tasks with the worker's task definition and command override. The AWS
console's "Start DLQ redrive" button does the same as `redrive`.

- `list` prints no payloads, because they can contain contact data. Read details from `OutboxJob`
  by id if needed.
- Fix the cause before a redrive. Redriven jobs run again from the start of their handler, and
  idempotency keeps work already done from repeating.

## Shutdown

On SIGTERM, the worker:
1. stops the relay and stops receiving;
2. lets running jobs finish;
3. stops a campaign after its current message, releases the campaign lease and makes its SQS
   message visible again at once, so another worker resumes it;
4. closes the database pools.

The 25-second watchdog of the API (`SHUTDOWN_TIMEOUT_MS`) applies too. A job cut off by the
watchdog is not lost: its claim lapses and SQS delivers it again.

**ECS worker service:**
- `stopTimeout: 30`;
- `initProcessEnabled: true`;
- no load balancer;
- container health check:

  ```json
  ["CMD", "node", "-e", "const s=require('fs').statSync(require('os').tmpdir()+'/zyva-worker-alive');process.exit(Date.now()-s.mtimeMs<60000?0:1)"]
  ```

## Memory

See [CONTAINER.md](CONTAINER.md#memory-sizing): measured with a campaign and webhooks running at once.

## What did not move, and what was not built

- **CSV import commit stays in the request.**
  - It is capped at 5,000 rows and 3 MB, and runs as one transaction: all rows or none.
  - The person importing waits for the result and sees it immediately.
  - Moving it would add a progress screen and partial-failure states for little gain at this size.
  - Revisit if the cap is raised.
- **The "send test event" button for a webhook stays synchronous.** It shows the receiver's answer
  at once: 3 quick attempts, then the status.
- **Provider rate limits:**
  - Campaigns pause 100 ms after each message, about 10 a second per campaign.
  - There is no shared limit across campaigns or workers. A per-provider token bucket (for example
    MSG91 or WhatsApp tier limits) is a proposed follow-up.

**Not built (proposed follow-ups):**
- appointment reminder messages sent at a set time before the visit (today reminders are follow-up
  tasks for staff);
- scheduled or recurring campaigns;
- time-based automation rules ("no contact in 7 days");
- a retention job that purges old `Message` and `AuditLog` rows (docs/DATA_RETENTION.md);
- per-provider rate limiting;
- an admin screen for the DLQ instead of the script.

Each would be a new job type on the same queue. Scheduled work would need a scheduler (EventBridge
Scheduler writing to SQS, or a periodic outbox scan).
