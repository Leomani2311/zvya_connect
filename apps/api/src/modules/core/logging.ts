import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { LoggerService, LogLevel } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";

/**
 * Structured logging: one JSON object per line on stdout (CloudWatch Logs reads it as is), with the
 * request id of the request being handled, and personal data and secrets removed before anything is
 * written. JSON is on in production, or with LOG_FORMAT=json; LOG_FORMAT=text keeps Nest's console
 * output. LOG_LEVEL: error | warn | log (default) | debug | verbose.
 */

const REDACTED = "[REDACTED]";
// Field names whose values are never logged, wherever they appear.
const SECRET_KEY = /pass(word)?|secret|token|cookie|authori[sz]ation|api[-_]?key|session|otp|totp|recovery|mfa|credential|signature|encryption|phone|mobile|email|^code$/i;
// Query-string parameters to blank out of logged URLs.
const SECRET_PARAM = /^(token|key|code|password|secret|signature|email|phone|hub\.verify_token)$/i;

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const API_KEY = /\bzk_[A-Za-z0-9]+_[A-Za-z0-9_-]+/g;
const SESSION_COOKIE = /(zyva_session=)[^;\s]+/gi;
const BEARER = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
// Long random strings (session, reset and invitation tokens, secrets). UUIDs are 36 characters and stay.
const LONG_TOKEN = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/g;
// Phone numbers: 10 to 15 digits, optionally with +, spaces or dashes. Dates have 8 digits and stay.
const PHONE_CANDIDATE = /(?<![\w.])\+?\d[\d\s-]{6,}\d(?![\w.])/g;

export function redactText(text: string): string {
  return text
    .replace(SESSION_COOKIE, `$1${REDACTED}`)
    .replace(BEARER, `$1${REDACTED}`)
    .replace(API_KEY, "[api-key]")
    .replace(EMAIL, "[email]")
    .replace(LONG_TOKEN, "[token]")
    .replace(PHONE_CANDIDATE, (match) => {
      const digits = match.replace(/\D/g, "").length;
      return digits >= 10 && digits <= 15 ? "[phone]" : match;
    });
}

/** Removes secrets from a URL's query string; the path is kept (ids are not personal data). */
export function redactUrl(url: string): string {
  const q = url.indexOf("?");
  if (q === -1) return redactText(url);
  const params = new URLSearchParams(url.slice(q + 1));
  for (const key of [...params.keys()]) if (SECRET_PARAM.test(key)) params.set(key, REDACTED);
  return redactText(`${url.slice(0, q)}?${params.toString().replace(/%5BREDACTED%5D/g, REDACTED)}`);
}

/** Deep copy with secret fields replaced and strings scrubbed. Safe on cycles and errors. */
export function redact(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 6) return "[…]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (value instanceof Error) return { name: value.name, message: redactText(value.message), stack: value.stack ? redactText(value.stack) : undefined };
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, seen, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = SECRET_KEY.test(key) ? REDACTED : redact(item, seen, depth + 1);
  return out;
}

const requestStore = new AsyncLocalStorage<{ requestId: string }>();
export const currentRequestId = () => requestStore.getStore()?.requestId;

const LEVELS: LogLevel[] = ["fatal", "error", "warn", "log", "debug", "verbose"];
export function jsonLogsEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.LOG_FORMAT === "json" || (env.LOG_FORMAT !== "text" && env.NODE_ENV === "production");
}
export function logLevels(env: NodeJS.ProcessEnv = process.env): LogLevel[] {
  const wanted = (env.LOG_LEVEL ?? "log") as LogLevel;
  const index = LEVELS.indexOf(wanted);
  return LEVELS.slice(0, index === -1 ? LEVELS.indexOf("log") + 1 : index + 1);
}

export class JsonLogger implements LoggerService {
  private enabled: Set<LogLevel>;
  constructor(private readonly write: (line: string) => void = (line) => process.stdout.write(`${line}\n`), levels: LogLevel[] = logLevels()) {
    this.enabled = new Set(levels);
  }
  setLogLevels(levels: LogLevel[]) { this.enabled = new Set(levels); }
  log(message: unknown, ...rest: unknown[]) { this.emit("info", "log", message, rest); }
  error(message: unknown, ...rest: unknown[]) { this.emit("error", "error", message, rest); }
  warn(message: unknown, ...rest: unknown[]) { this.emit("warn", "warn", message, rest); }
  debug(message: unknown, ...rest: unknown[]) { this.emit("debug", "debug", message, rest); }
  verbose(message: unknown, ...rest: unknown[]) { this.emit("verbose", "verbose", message, rest); }
  fatal(message: unknown, ...rest: unknown[]) { this.emit("fatal", "fatal", message, rest); }

  private emit(level: string, nestLevel: LogLevel, message: unknown, rest: unknown[]) {
    if (!this.enabled.has(nestLevel)) return;
    // Nest passes (message, context) or, for errors, (message, stack, context).
    const args = [...rest];
    const context = typeof args.at(-1) === "string" ? String(args.pop()) : undefined;
    const stack = level === "error" && typeof args[0] === "string" && args[0].includes("\n    at ") ? String(args.shift()) : undefined;
    const entry: Record<string, unknown> = { time: new Date().toISOString(), level, ...(context ? { context } : {}) };
    const requestId = currentRequestId();
    if (requestId) entry.requestId = requestId;
    if (message instanceof Error) Object.assign(entry, { msg: redactText(message.message), error: redact(message) });
    else if (message && typeof message === "object") Object.assign(entry, redact(message) as object);
    else entry.msg = redactText(String(message));
    if (stack) entry.stack = redactText(stack);
    if (args.length) entry.details = redact(args);
    let line: string;
    try { line = JSON.stringify(entry); } catch { line = JSON.stringify({ time: entry.time, level, msg: "unserialisable log entry" }); }
    this.write(line);
  }
}

const REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Express middleware: gives every request an id (a well-formed X-Request-Id from the load balancer
 * is kept, anything else is replaced), returns it in the X-Request-Id response header, makes it
 * available to every log line written while handling the request, and writes one access-log line
 * when the response finishes. The access log never includes bodies, cookies or headers.
 */
export function requestLogging(logger: LoggerService) {
  return (request: Request, response: Response, next: NextFunction) => {
    const incoming = request.get("x-request-id");
    const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    response.setHeader("X-Request-Id", requestId);
    const started = process.hrtime.bigint();
    response.on("finish", () => {
      const durationMs = Number((process.hrtime.bigint() - started) / 1000n) / 1000;
      const path = request.originalUrl ?? request.url;
      if (/\/health\/(live|ready)$/.test(path.split("?")[0] ?? "") && response.statusCode < 400) return; // load balancer probes
      requestStore.run({ requestId }, () => logger.log({ msg: "request", method: request.method, path: redactUrl(path), status: response.statusCode, durationMs, ip: request.ip }, "HTTP"));
    });
    requestStore.run({ requestId }, next);
  };
}
