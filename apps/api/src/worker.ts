import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { rowLevelSecurityProblems } from "@zyva/database";
import { encryptionConfigProblem } from "./modules/core/crypto.js";
import { markStarted } from "./modules/core/lifecycle.js";
import { JsonLogger, jsonLogsEnabled, logLevels } from "./modules/core/logging.js";
import { WorkerModule, WorkerRunner } from "./modules/jobs/worker.module.js";

/**
 * Background worker: publishes outbox jobs to SQS and runs them (modules/jobs). Same image as the
 * API, started with `node dist/worker.js`. See docs/WORKER.md.
 */
async function bootstrap() {
  const production = process.env.NODE_ENV === "production";
  if (jsonLogsEnabled()) Logger.overrideLogger(new JsonLogger());
  const keyProblem = encryptionConfigProblem();
  if (keyProblem) throw new Error(`Refusing to start: ${keyProblem}`);
  const problems = await rowLevelSecurityProblems({ strict: production });
  if (problems.length) {
    if (production) throw new Error(`Refusing to start: database security checks failed:\n- ${problems.join("\n- ")}`);
    for (const problem of problems) new Logger("Database").warn(problem);
  }
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: jsonLogsEnabled() ? new JsonLogger() : logLevels() });
  // SIGTERM: stop receiving, finish running jobs (a campaign goes back on the queue), close the pools.
  app.enableShutdownHooks(["SIGTERM", "SIGINT"]);
  markStarted({ ownsDatabase: true });
  app.get(WorkerRunner).start();
}

bootstrap().catch((error: Error) => {
  if (jsonLogsEnabled()) new JsonLogger().fatal(error, "Bootstrap");
  else console.error(error);
  process.exit(1);
});
