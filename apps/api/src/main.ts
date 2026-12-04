import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { rowLevelSecurityProblem } from "@zyva/database";
import { createApp } from "./app.js";

async function bootstrap() {
  const rlsProblem = await rowLevelSecurityProblem();
  if (rlsProblem) {
    if (process.env.NODE_ENV === "production") throw new Error(rlsProblem);
    new Logger("Database").warn(`${rlsProblem} Tenant isolation then relies on application filters only.`);
  }
  const app = await createApp();
  await app.listen(Number(process.env.API_PORT ?? 4000), "0.0.0.0");
}

void bootstrap();
