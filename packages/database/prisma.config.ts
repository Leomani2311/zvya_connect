import { config } from "dotenv";
import { fileURLToPath } from "node:url";
import { defineConfig, env } from "prisma/config";

// Load the repository-root .env so Prisma commands work whether they are run
// from the root (`pnpm db:migrate`) or from packages/database directly.
// Variables already set in the environment take precedence.
config({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });

const shadowDatabaseUrl = process.env.SHADOW_DATABASE_URL;

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: {
    url: env("DATABASE_URL"),
    ...(shadowDatabaseUrl ? { shadowDatabaseUrl } : {}),
  },
});
