// Phase 3: logging redaction and request ids, health probes, graceful shutdown, closing the
// database pools, and the limit on concurrent password hashing.
// This file ends the shared database pools in its last test, so it must stay a file of its own
// (node --test runs each file in its own process).
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import type { INestApplication } from "@nestjs/common";
import { pingDatabase } from "@zyva/database";
import { createApp } from "../src/app.js";
import { markStarted, readiness, resetLifecycleForTests } from "../src/modules/core/lifecycle.js";
import { JsonLogger, redact, redactText, redactUrl } from "../src/modules/core/logging.js";
import { hashPassword, passwordHashLoad, setPasswordHashConcurrency, verifyPassword } from "../src/modules/core/password.js";

process.env.SHUTDOWN_TIMEOUT_MS = "120000"; // the shutdown watchdog must not fire during the tests

const apps: INestApplication[] = [];
after(async () => { for (const app of apps) await app.close().catch(() => undefined); });

async function start(lines: string[] = []) {
  resetLifecycleForTests();
  const app = await createApp({ logger: new JsonLogger((line) => lines.push(line), ["error", "warn", "log"]), abortOnError: false });
  await app.listen(0, "127.0.0.1");
  apps.push(app);
  return { app, url: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`, lines };
}

const SECRETS = {
  password: "Sup3r-Secret-Passw0rd!",
  sessionToken: "Qm9vdHN0cmFwLXNlc3Npb24tdG9rZW4tdmFsdWUtMTIzNDU2Nzg5MA",
  apiKey: "zk_ab12cd34_s3cr3tPartOfTheApiKey0987654321",
  email: "patient.name@example.in",
  phone: "+91 98765 43210",
};

test("redaction removes secrets and personal data, keeps ids and dates", () => {
  const entry = redact({
    password: SECRETS.password, newPassword: SECRETS.password, token: SECRETS.sessionToken,
    headers: { cookie: `zyva_session=${SECRETS.sessionToken}`, authorization: `Bearer ${SECRETS.apiKey}` },
    customer: { id: "3f1c2a9e-8b7d-4c6e-9a1b-2d3e4f5a6b7c", email: SECRETS.email, phone: SECRETS.phone, city: "Chennai" },
    note: `Call ${SECRETS.phone} or write to ${SECRETS.email}; key ${SECRETS.apiKey}; token ${SECRETS.sessionToken}`,
    createdAt: "2026-12-11T09:30:00.000Z", status: 404, count: 1234567,
  });
  const text = JSON.stringify(entry);
  for (const [name, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `${name} leaked: ${text}`);
  assert.ok(!text.includes("98765"), "phone digits leaked");
  assert.match(text, /3f1c2a9e-8b7d-4c6e-9a1b-2d3e4f5a6b7c/, "uuid kept");
  assert.match(text, /2026-12-11T09:30:00.000Z/, "date kept");
  assert.match(text, /"city":"Chennai"/);
  assert.match(text, /"status":404/);
  assert.match(text, /1234567/, "short numbers are not phone numbers");
  assert.equal(redactText("cookie: zyva_session=abc; other=1"), "cookie: zyva_session=[REDACTED]; other=1");
  assert.equal(redactUrl("/api/v1/auth/verify?token=abcdef&next=%2Fdash"), "/api/v1/auth/verify?token=[REDACTED]&next=%2Fdash");
});

test("the JSON logger writes one redacted object per line, errors included", () => {
  const lines: string[] = [];
  const logger = new JsonLogger((line) => lines.push(line));
  logger.log({ msg: "signed in", email: SECRETS.email, userId: "u-1" }, "Auth");
  logger.warn(`reset requested for ${SECRETS.email}`, "Auth");
  const error = new Error(`provider rejected ${SECRETS.phone} with key ${SECRETS.apiKey}`);
  logger.error(error.message, error.stack, "Messaging");
  logger.debug("not written at the default level");
  assert.equal(lines.length, 3);
  const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(parsed.map((p) => [p.level, p.context]), [["info", "Auth"], ["warn", "Auth"], ["error", "Messaging"]]);
  assert.equal(parsed[0]!.userId, "u-1");
  assert.ok(typeof parsed[2]!.stack === "string" && parsed[2]!.stack.includes("at "), "stack kept");
  const all = lines.join("\n");
  for (const secret of [SECRETS.email, SECRETS.phone, SECRETS.apiKey]) assert.ok(!all.includes(secret), `${secret} leaked`);
});

test("every request gets an id, returned in X-Request-Id and written in the access log", async () => {
  const { url, lines } = await start();
  const mine = await fetch(`${url}/api/v1/auth/me?token=${SECRETS.sessionToken}`, { headers: { "x-request-id": "lb-trace-12345678" } });
  assert.equal(mine.status, 401);
  assert.equal(mine.headers.get("x-request-id"), "lb-trace-12345678");
  const bad = await fetch(`${url}/api/v1/auth/me`, { headers: { "x-request-id": "bad id\twith spaces" } });
  const generated = bad.headers.get("x-request-id") ?? "";
  assert.match(generated, /^[0-9a-f-]{36}$/, "a malformed incoming id is replaced");
  await new Promise((r) => setTimeout(r, 50)); // the access line is written on "finish"
  const access = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === "request");
  const first = access.find((l) => l.requestId === "lb-trace-12345678");
  assert.ok(first, `no access line for the request: ${lines.join("\n")}`);
  assert.equal(first.status, 401);
  assert.equal(first.path, "/api/v1/auth/me?token=[REDACTED]");
  assert.equal(typeof first.durationMs, "number");
  assert.ok(access.some((l) => l.requestId === generated));
  assert.ok(!lines.join("\n").includes(SECRETS.sessionToken));
});

test("health: live always answers; ready only after the start-up checks, with no details", async () => {
  const { url, lines } = await start();
  const live = await fetch(`${url}/api/v1/health/live`);
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { status: "ok" });

  const before = await fetch(`${url}/api/v1/health/ready`);
  assert.equal(before.status, 503, "not ready before main.ts marks the start-up checks as passed");
  assert.deepEqual(await before.json(), { status: "unavailable" });

  markStarted({ ownsDatabase: false });
  const ready = await fetch(`${url}/api/v1/health/ready`);
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ready.json(), { status: "ok" });

  // Probes are not rate limited and successful ones are not in the access log.
  const many = await Promise.all(Array.from({ length: 30 }, () => fetch(`${url}/api/v1/health/ready`).then((r) => r.status)));
  assert.ok(many.every((s) => s === 200));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!lines.some((l) => l.includes('"path":"/api/v1/health/ready"') && l.includes('"status":200')));
});

test("shutdown: readiness turns 503, a request in progress finishes, new connections are refused", async () => {
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  resetLifecycleForTests();
  const app = await createApp({ logger: ["error"], abortOnError: false });
  // A slow route standing in for a long request (an export, a report), registered before Nest's routes.
  app.use("/slow", async (_req: unknown, res: { json: (b: unknown) => void }) => { await released; res.json({ done: true }); });
  await app.listen(0, "127.0.0.1");
  apps.push(app);
  const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  markStarted({ ownsDatabase: false });

  const inFlight = fetch(`${url}/slow`);
  await new Promise((r) => setTimeout(r, 100));
  const closing = app.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await readiness(), { ready: false, reason: "shutting down" });
  await assert.rejects(fetch(`${url}/api/v1/health/live`), "new connections are refused once shutdown starts");

  release();
  const response = await inFlight;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { done: true });
  await closing;
  apps.splice(apps.indexOf(app), 1);
});

test("at most PASSWORD_HASH_CONCURRENCY hashes run at once; the rest queue and all finish", async () => {
  setPasswordHashConcurrency(2);
  let peak = 0;
  const sampler = setInterval(() => { peak = Math.max(peak, passwordHashLoad().running); }, 2);
  const hashes = await Promise.all(Array.from({ length: 6 }, (_, i) => hashPassword(`password-${i}-long-enough`)));
  clearInterval(sampler);
  assert.equal(passwordHashLoad().running, 0);
  assert.equal(passwordHashLoad().waiting, 0);
  assert.ok(peak <= 2, `peak ${peak}`);
  assert.ok(peak >= 1);
  assert.ok(await verifyPassword(hashes[3]!, "password-3-long-enough"));
  assert.ok(!(await verifyPassword(hashes[3]!, "wrong")));
});

// Last: closes the shared pools for this process.
test("when the process owns the database, shutdown closes both pools", async () => {
  const { app } = await start();
  markStarted({ ownsDatabase: true });
  assert.equal(await pingDatabase(), true);
  await app.close();
  apps.splice(apps.indexOf(app), 1);
  assert.equal(await pingDatabase(500), false, "the pool is closed");
});
