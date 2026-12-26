# Cloud Run image for the feed service. Node runs the TypeScript directly and node:sqlite is built
# in; only the src/service package's dependencies are installed. The consolidated feed DB is baked
# in; data refreshes by rebuilding + redeploying (registry cadence is monthly).
FROM node:26.15.1-slim AS deps

WORKDIR /app
RUN npm install --global pnpm@12.18.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY src/service/package.json ./src/service/
RUN pnpm --filter metal-birds-feed-service --prod --ignore-scripts deploy /deps

FROM node:26.15.1-slim

WORKDIR /app

COPY package.json ./
COPY --from=deps /deps/node_modules ./node_modules
COPY src/service/package.json src/service/*.ts ./src/service/
COPY src/feed-row.ts ./src/feed-row.ts
COPY src/registration.ts ./src/registration.ts
COPY feed.sqlite ./feed.sqlite

ENV PORT=8080 MBF_FEED_DB_PATH=/app/feed.sqlite
EXPOSE 8080

# FEED_TOKEN (a UUID) gates every request — set it as a Cloud Run secret/env var.
USER node
CMD ["node", "src/service/server.ts"]
