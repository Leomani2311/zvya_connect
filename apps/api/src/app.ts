import "reflect-metadata";
import { ValidationPipe, type NestApplicationOptions } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { AppModule } from "./modules/app.module.js";

/** The configured API application, not yet listening (main.ts starts it; tests start it on a free port). */
export async function createApp(options: Pick<NestApplicationOptions, "logger" | "abortOnError"> = {}) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, ...options });
  // CSV imports are sent as JSON text; allow up to 3 MB (the service enforces the same limit).
  app.useBodyParser("json", { limit: "3mb" });
  if (process.env.NODE_ENV === "production") {
    app.getHttpAdapter().getInstance().set("trust proxy", 1);
  }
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
