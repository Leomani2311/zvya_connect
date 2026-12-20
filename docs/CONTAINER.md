# API container

The API runs as one Docker image on ECS. A second image runs database migrations as a one-off
task. Both are built from the root `Dockerfile`.

```bash
docker build --target api     -t zyva-api:$(git rev-parse --short HEAD)     .
docker build --target migrate -t zyva-migrate:$(git rev-parse --short HEAD) .
```

Tag images with the commit, never `latest`. ECR is set to immutable tags in Phase 5.

## What is in the images

| Stage | Contents |
|---|---|
| `build` | Full lockfile-frozen install, `prisma generate`, TypeScript build of `@zyva/database` and `@zyva/api` |
| `prod-deps` | `pnpm install --frozen-lockfile --prod --filter "@zyva/api..."`: production dependencies only |
| `api` (runtime) | Node 22.20 slim, production `node_modules`, the two `dist` folders. Runs as the `node` user; app files are owned by root, so the process cannot change them. No Prisma CLI, TypeScript or test code |
| `migrate` | The `build` stage, so it has the Prisma CLI and `prisma/migrations`. Runs `prisma migrate deploy` as the `node` user |

- **No secrets in images.** Everything sensitive (`DATABASE_URL`, `DATABASE_SYSTEM_URL`,
  `SESSION_SECRET`, `ENCRYPTION_KEY`, provider keys) arrives as environment variables from Secrets
  Manager in the task definition. `.dockerignore` keeps every `.env*` file out of the build context.
- **Why not `pnpm deploy`.** With pnpm 9.1 it resolved all 368 packages again instead of reusing the
  lockfile, so the image could contain versions that were never tested. Lockfile-frozen installs are
  used instead.
- **Pin the base image** by digest in production: `node:22.20.0-bookworm-slim@sha256:…`.

## Runtime settings

| Variable | Default in image | Meaning |
|---|---|---|
| `NODE_ENV` | `production` | Enables the strict start-up checks, `Secure` cookies, JSON logs |
| `API_PORT` | `4000` | Listening port |
| `LOG_FORMAT` | `json` | `json` (one object per line) or `text` |
| `LOG_LEVEL` | `log` | `error`, `warn`, `log`, `debug` or `verbose` |
| `PASSWORD_HASH_CONCURRENCY` | `2` | Argon2id hashes that may run at once (64 MiB each) |
| `NODE_OPTIONS` | `--max-old-space-size=256` | V8 heap cap; see sizing below |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | Exit anyway if shutdown takes longer; keep it below the ECS `stopTimeout` (30 s) |

The API also refuses to start in production without `ENCRYPTION_KEY`, with a bad `WEB_ORIGIN`
(docs/DEPLOY_WEB.md), or when the database role checks fail (docs/DATABASE_ROLES.md). Each refusal is
one JSON `fatal` line and exit code 1.

## Health checks

| Path | Answers 200 when | Use it for |
|---|---|---|
| `GET /api/v1/health/live` | The process is running | Container health check (ECS restarts the task if it fails) |
| `GET /api/v1/health/ready` | The start-up checks passed, the database answers within 2 s, the row-level security check still passes (re-run every 5 minutes; production only), and no shutdown has begun | Load balancer target health check |

Both endpoints:
- are public and not rate limited;
- answer only `{"status":"ok"}` or `{"status":"unavailable"}` (503), with `Cache-Control: no-store`;
- log the reason when readiness changes, never in the response;
- leave successful probes out of the access log.

ECS container health check (the image has no curl):

```json
["CMD", "node", "-e", "fetch('http://127.0.0.1:4000/api/v1/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
```

## Shutdown

`main.ts` calls `app.enableShutdownHooks(["SIGTERM", "SIGINT"])`. When ECS stops a task:
1. Readiness turns 503 at once.
2. The HTTP server stops accepting connections, and requests in progress finish.
3. Both database pools close (runtime and `zyva_system`).
4. If this takes longer than `SHUTDOWN_TIMEOUT_MS`, the process exits with code 1.

Behind a load balancer, ECS deregisters the target and waits for the deregistration delay before
sending SIGTERM. Set that delay to about 15 s.

Task settings for Phase 5:
- `stopTimeout: 30`;
- `initProcessEnabled: true`, which adds tini so Node does not run as PID 1 without an init.

Campaigns, messages, webhooks and emails run in the separate worker (docs/WORKER.md), so an API
shutdown never interrupts them. The worker has its own shutdown behaviour, described there.

## Logging

With `LOG_FORMAT=json`, every log line is one JSON object on stdout, which CloudWatch Logs reads as
it is:

```json
{"time":"2026-12-11T09:30:00.000Z","level":"info","context":"HTTP","requestId":"…","msg":"request","method":"GET","path":"/api/v1/auth/verify?token=[REDACTED]","status":200,"durationMs":12.4,"ip":"203.0.113.9"}
```

- **Request ids.** Each request gets one: a well-formed incoming `X-Request-Id` is kept, anything
  else is replaced with a UUID. It is returned in the `X-Request-Id` response header and attached to
  every log line written while the request is handled.
- **Access log.** One line per request with the method, path (query secrets blanked), status,
  duration and client IP. It never includes bodies, headers or cookies.
- **Redaction** (`modules/core/logging.ts`), applied to every line, errors and stack traces included:
  - fields named like passwords, tokens, secrets, cookies, authorization, API keys, sessions,
    MFA/OTP codes, credentials, signatures, email or phone are replaced with `[REDACTED]`;
  - inside any text: email addresses, phone numbers (10 to 15 digits), `zk_` API keys, bearer
    tokens, the session cookie, and random strings of 40 or more characters are replaced;
  - UUIDs, dates and short numbers stay readable.

  Tested in `apps/api/test/container-readiness.test.ts`.

## Migrations

Production images do not contain the Prisma CLI. Migrations run from the `migrate` image as a
one-off ECS task, with `DATABASE_URL` set to the **owner** role (docs/DATABASE_ROLES.md), never the
runtime role.

**Order on every release:**
1. Build and push both images for the commit.
2. Run the migrate task and wait for exit code 0. If it fails, stop: nothing is deployed.
3. Deploy the API (and later the worker) with the new image, and wait for the service to be stable
   and `/health/ready` to answer 200.
4. If the deploy fails, roll back to the previous image. The schema stays where it is, which is
   safe because of the rule below.

**Rule: every migration must work with the previous app version.** During a deploy, and after a
rollback, the old code runs against the new schema. So a release may:
- add tables;
- add nullable columns, or columns with a default;
- add indexes;
- add enum values that the old code never reads.

It may **not**, in the same release as the code change:
- drop or rename a column or table the previous version uses;
- add `NOT NULL` without a default;
- change a column's type;
- tighten a constraint that old code could violate.

Do those in two releases ("expand, then contract"):
1. Add the new shape and make the code write both.
2. Once no running version uses the old shape, remove it.

Also:
- An index on a large table may need `CREATE INDEX CONCURRENTLY`, in a migration of its own
  (Prisma runs each migration in a transaction, and `CONCURRENTLY` cannot run in one).
- Migrations are never edited after they have been applied anywhere.
- New tables get their grants automatically through the default privileges set up by
  `packages/database/sql/roles.sql`.
- A table made append-only also needs the `REVOKE` described in docs/DATABASE_ROLES.md.

## Memory sizing

**How it was measured.** `memory-load.mjs` (a scratch script, not in the repo) started the built API
(`node dist/main.js`) against local PostgreSQL with the 1,000-record demo data, and sampled the
process's resident memory every 250 ms. Three phases:
- idle for 8 s;
- 40 parallel signed-in readers for 30 s, cycling through customers (100 per page), leads, follow-ups,
  appointments, the report summary and lead scores;
- then 24 simultaneous sign-ins.

Measured on Windows (working set) with Node 22.20, on 11 December 2026. Linux container numbers
will differ somewhat. Confirm in staging with CloudWatch Container Insights before trusting the
margins.

| Hash concurrency | Heap cap | Idle | Under reads (peak) | 24 sign-ins (peak) | After |
|---|---|---|---|---|---|
| 16 (unlimited in practice) | none | 181 MB | 446 MB | 686 MB | 422 MB |
| 2 | none | 157 MB | 447 MB | 571 MB | 443 MB |
| 2 | 384 MB | 160 MB | 256 MB | 365 MB | 218 MB |
| **2** | **256 MB** | 159 MB | 246 MB | 374 MB | 247 MB |

What the numbers show:
- Without a heap cap, Node keeps garbage until memory is plentiful, so peaks of 450 to 690 MB say
  more about V8 than about need. With a cap, the same load peaks at about 250 MB for reads and
  370 MB for sign-ins, with no errors.
- Sign-ins add about 64 MB per concurrent hash. Limiting hashing to 2 removed about 115 MB of peak
  in the uncapped runs.
- **Throughput (re-measured in Phase 4).** The first runs read memory with a blocking call inside
  the process that also generated the load, which slowed the load itself: their latency figures
  (p50 1.5 s, about 23 requests per second) were wrong. The memory figures are unaffected. Re-run
  with non-blocking sampling (limit 2, heap cap 256 MB):
  - about 39 requests per second at 40 concurrent readers on these heavy list and report
    endpoints, p50 0.85 s, p95 2.2 s;
  - 24 simultaneous sign-ins: p50 0.9 s, slowest 1.5 s;
  - memory: idle 159 MB, reads peak 244 MB, sign-ins peak 378 MB.

  No single-endpoint profile was taken. Revisit if real traffic gets near this.
- **Worker (measured in Phase 4).** The compiled worker with a 256 MB heap cap, concurrency 4 and
  no pause between campaign messages ran a 2,000-recipient email campaign and 2,000 webhook
  deliveries at the same time. SES was a local fake (through `AWS_ENDPOINT_URL`) and webhooks went
  to a local receiver. Results:
  - all 4,000 jobs finished in 76 s with no failures;
  - resident memory averaged 187 MB under that load and peaked at about 200 MB (start-up included).

**Decision: t3.small (2 GiB) for the first customer, with these limits:**

| Container | Memory (hard limit) | Heap cap | Why |
|---|---|---|---|
| API | 512 MiB | 256 MB | Worst case: 256 MB heap + 2 × 64 MB argon2 + about 100 MB native = about 490 MB. Measured peak 374 MB |
| Worker | 512 MiB | 256 MB | Measured peak about 200 MB with a campaign and webhooks running at once (above) |
| Migrate (one-off) | 512 MiB | default | Runs before a deploy, not alongside steady load |

- **Budget.** t3.small leaves roughly 1.6 to 1.7 GiB for tasks after the OS and the ECS agent
  (estimate; read the instance's registered memory in ECS). Steady state is API + worker = 1 GiB. A
  rolling deploy briefly adds a second API task (1.5 GiB), which still fits. Run the migrate task
  before the deploy, not during it.
- **When to move to t3.medium (4 GiB):**
  - a second API task is needed for load;
  - memory alarms (Phase 7) show tasks near their limits;
  - deploys fail for lack of memory.
- **CPU credits.** Argon2 and report queries are CPU-heavy in bursts. The launch template sets
  `unlimited` credit mode (`infra/terraform/modules/compute`, variable `cpu_credits`), so bursts are
  not throttled to the 20% baseline. Surplus credits are billed; Phase 7 alarms on them.

## Run locally

Docker was not available when this was written, so the commands below are untested here:

```bash
docker build --target api -t zyva-api:local .
docker run --rm -p 4000:4000 --env-file .env -e NODE_ENV=development -e LOG_FORMAT=json zyva-api:local
curl -s localhost:4000/api/v1/health/live
```

With `NODE_ENV=development` the strict production checks are skipped. A `localhost` database URL
inside a container means the container itself: use `host.docker.internal` on Docker Desktop.
