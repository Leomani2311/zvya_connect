import express from "express";
import { FILE_MAX_BYTES } from "./modules/knowledge/knowledge-files.module.js";
import "reflect-metadata";
import { Logger, ValidationPipe, type NestApplicationOptions } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { AppModule } from "./modules/app.module.js";
import { JsonLogger, jsonLogsEnabled, logLevels, requestLogging } from "./modules/core/logging.js";

const PUBLIC_BODY_LIMIT = 16 * 1024;

/** The configured API application, not yet listening (main.ts starts it; tests start it on a free port). */
export async function createApp(options: Pick<NestApplicationOptions, "logger" | "abortOnError"> = {}) {
  // JSON lines with redaction in production (or LOG_FORMAT=json); Nest's console output otherwise.
  const logger = options.logger ?? (jsonLogsEnabled() ? new JsonLogger() : logLevels());
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, ...options, logger });
  // First, so every later log line and the access log carry the request id.
  app.use(requestLogging(new Logger("HTTP")));
  // Public, unauthenticated form posts get a small body limit (16 KB, declared up front), checked before any parsing.
  app.use("/api/v1/public", (request: import("express").Request, response: import("express").Response, next: import("express").NextFunction) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") { next(); return; }
    const length = Number(request.get("content-length"));
    if (!Number.isFinite(length) || length > PUBLIC_BODY_LIMIT) {
      response.status(413).json({ statusCode: 413, message: "Request body too large" });
      return;
    }
    next();
  });
  // Company knowledge file uploads: the raw file as the body, up to 25 MB, on that route only (the
  // service checks size, type and permissions again).
  app.use("/api/v1/organisations/:organisationId/knowledge/files", (request: import("express").Request, response: import("express").Response, next: import("express").NextFunction) => {
    if (request.method !== "POST") { next(); return; }
    const length = Number(request.get("content-length"));
    if (!Number.isFinite(length) || length > FILE_MAX_BYTES) { response.status(413).json({ statusCode: 413, code: "FILE_TOO_LARGE", message: "Files must be 25 MB or smaller" }); return; }
    next();
  }, express.raw({ type: "application/octet-stream", limit: FILE_MAX_BYTES }));
  // CSV imports are sent as JSON text; allow up to 3 MB (the service enforces the same limit).
  app.useBodyParser("json", { limit: "3mb" });
  // Proxies in front of the API whose X-Forwarded-For entries are trusted for the client IP (rate limits,
  // audit). 1 behind an ALB; 2 behind CloudFront + ALB, or use CLIENT_IP_HEADER (modules/core/throttle.ts).
  const proxyHops = Number(process.env.TRUSTED_PROXY_HOPS ?? (process.env.NODE_ENV === "production" ? 1 : 0));
  if (proxyHops > 0) app.getHttpAdapter().getInstance().set("trust proxy", proxyHops);
  app.setGlobalPrefix("api/v1");
  app.use(helmet());
  app.use(cookieParser());
  const configuredWebOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000";
  const isAllowedOrigin = (origin: string) => origin === configuredWebOrigin
    || (process.env.NODE_ENV !== "production" && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  app.use((request: import("express").Request, response: import("express").Response, next: import("express").NextFunction) => {
    const origin = request.get("origin");
    if (origin && !isAllowedOrigin(origin)) {
      response.status(403).json({ statusCode: 403, message: "Origin not allowed" });
      return;
    }
    next();
  });
  app.enableCors({
    origin: process.env.NODE_ENV === "production" ? configuredWebOrigin : true,
    credentials: true,
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  return app;
}
