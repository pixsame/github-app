# syntax=docker/dockerfile:1
#   docker compose -f docker-compose.yml build
FROM node:24-alpine AS base
# pnpm is resolved from "packageManager" in package.json
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# production dependencies only, installed from the same lockfile
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

# Runtime: artifacts are cached on the /data volume (capped by CACHE_MAX_BYTES, 1 GiB by default),
# streamed to and from disk, never held in memory whole. See README, "Running on a small host".
FROM node:24-alpine AS runtime
# the commit this image was built from; printed by /healthz and in report footers
ARG GIT_SHA=
ENV NODE_ENV=production \
    PORT=3100 \
    HOST=0.0.0.0 \
    CACHE_DIR=/data/cache \
    LOG_FORMAT=json \
    DEPLOYED_COMMIT=${GIT_SHA}
WORKDIR /app
COPY package.json ./
COPY --from=deps /repo/node_modules ./node_modules
COPY --from=build /repo/dist ./dist
RUN mkdir -p /data/cache && chown -R node:node /data
USER node
VOLUME /data
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "dist/server.js"]
