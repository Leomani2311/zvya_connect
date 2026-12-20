# syntax=docker/dockerfile:1.7
# Zyva Connect API image (and a separate database migration image). docs/CONTAINER.md.
#
#   docker build --target api     -t zyva-api:<git-sha>     .
#   docker build --target migrate -t zyva-migrate:<git-sha> .
#
# No secrets are baked in: DATABASE_URL, DATABASE_SYSTEM_URL, SESSION_SECRET, ENCRYPTION_KEY and the
# provider keys arrive as environment variables from Secrets Manager when the task starts.
# Pin the base image by digest in production (node:22.20.0-bookworm-slim@sha256:…).

ARG NODE_VERSION=22.20.0

FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
# The pnpm version the lockfile was written with (package.json "packageManager").
RUN corepack enable && corepack prepare pnpm@9.1.0 --activate
WORKDIR /app

# Every workspace manifest, so the frozen lockfile matches the workspace exactly.
FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/database/package.json packages/database/

# ---- Build: all dependencies, generate the Prisma client, compile ----
FROM manifests AS build
# Full install: prisma.config.ts needs the root dev tools (dotenv), and the Prisma CLI is a dev dependency.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/database packages/database
COPY apps/api apps/api
# `prisma generate` reads the config, which requires DATABASE_URL to be set; it does not connect.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm --filter @zyva/database db:generate \
 && pnpm --filter @zyva/database build \
 && pnpm --filter @zyva/api build

# ---- Production dependencies only, from the same lockfile ----
FROM manifests AS prod-deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod --filter "@zyva/api..."

# ---- Migration image: Prisma CLI + migrations; run as a one-off task with the owner role ----
FROM build AS migrate
WORKDIR /app/packages/database
# RDS certificate authorities (docs/TERRAFORM.md, "Database TLS"). Fetched at build time over HTTPS.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
USER node
# DATABASE_URL must be the table owner (migrations change tables). Never the runtime role.
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy", "--config", "prisma.config.ts"]

# ---- Runtime image ----
FROM node:${NODE_VERSION}-bookworm-slim AS api
ENV NODE_ENV=production \
    API_PORT=4000 \
    LOG_FORMAT=json \
    PASSWORD_HASH_CONCURRENCY=2 \
    NODE_OPTIONS="--max-old-space-size=256"
WORKDIR /app
# RDS certificate authorities, so DATABASE_URL can use sslmode=verify-full. The task definitions set
# NODE_EXTRA_CA_CERTS to this file (docs/TERRAFORM.md, "Database TLS").
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
# The workspace layout as pnpm installed it (node_modules/.pnpm plus per-package symlinks).
# Files stay owned by root and read-only to the app user.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/packages/database/node_modules ./packages/database/node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/database/package.json ./packages/database/
COPY --from=build /app/packages/database/dist ./packages/database/dist
COPY --from=build /app/apps/api/package.json ./apps/api/
COPY --from=build /app/apps/api/dist ./apps/api/dist
WORKDIR /app/apps/api
USER node
EXPOSE 4000
STOPSIGNAL SIGTERM
# For `docker run`; on ECS the task definition's health check (same command) is what counts.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||4000)+'/api/v1/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# The background worker runs from this same image with the command ["node", "dist/worker.js"]
# (docs/WORKER.md); its task definition replaces this health check with a heartbeat-file check.
CMD ["node", "dist/main.js"]
