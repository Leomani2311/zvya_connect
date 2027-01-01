import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { rowLevelSecurityProblems } from "@zyva/database";
import { createApp } from "./app.js";
import { encryptionConfigProblem } from "./modules/core/crypto.js";
import { liveCatalogueProblems } from "./modules/core/entitlement-registry.js";
import { webOriginProblem } from "./modules/core/web-origin.js";
import { markStarted } from "./modules/core/lifecycle.js";
import { JsonLogger, jsonLogsEnabled } from "./modules/core/logging.js";

async function bootstrap() {
  // Production refuses to start unless PostgreSQL itself enforces tenant isolation (docs/DATABASE_ROLES.md).
  const production = process.env.NODE_ENV === "production";
  if (jsonLogsEnabled()) Logger.overrideLogger(new JsonLogger());
  const keyProblem = encryptionConfigProblem();
  if (keyProblem) throw new Error(`Refusing to start: ${keyProblem}`);
  const originProblem = webOriginProblem();
  if (originProblem) throw new Error(`Refusing to start: ${originProblem}`);
  const problems = await rowLevelSecurityProblems({ strict: production });
  if (problems.length) {
    if (production) throw new Error(`Refusing to start: database security checks failed:\n- ${problems.join("\n- ")}`);
    const log = new Logger("Database");
    for (const problem of problems) log.warn(problem);
    log.warn("Tenant isolation may then rely on application filters only.");
  }
  // A module naming a key the registry lacks would switch nothing: report it, but keep serving
  // (the catalogue is data; refusing to start over it would turn a typo into an outage).
  const catalogue = await liveCatalogueProblems();
  if (catalogue.length) {
    const log = new Logger("Entitlements");
    for (const problem of catalogue) log.error(problem);
  }
  const app = await createApp();
  // SIGTERM (ECS stopping the task) and SIGINT: readiness turns 503, requests in progress finish,
  // then the database pools close (modules/core/lifecycle.ts).
  app.enableShutdownHooks(["SIGTERM", "SIGINT"]);
  await app.listen(Number(process.env.API_PORT ?? 4000), "0.0.0.0");
  markStarted({ ownsDatabase: true });
}

bootstrap().catch((error: Error) => {
  // Start-up failures are logged in the same format as everything else, then the process exits.
  if (jsonLogsEnabled()) new JsonLogger().fatal(error, "Bootstrap");
  else console.error(error);
  process.exit(1);
});
