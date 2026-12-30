# ── Stage 1: Builder (runs natively on build host) ────────────────────────────
FROM --platform=$BUILDPLATFORM node:22-alpine AS builder

WORKDIR /build

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.server.json vite.config.ts ./
COPY src ./src
COPY index.html ./
COPY public ./public

RUN npm run build

# ── Stage 2: Production dependencies (pure JS runtime, built natively) ────────
FROM --platform=$BUILDPLATFORM node:22-alpine AS prod-deps

WORKDIR /deps

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# ── Stage 3: Runner (target architecture) ─────────────────────────────────────
FROM node:22-alpine AS runner

ENV NODE_ENV=production

RUN apk add --no-cache su-exec \
  && addgroup -S bitsearch \
  && adduser -S bitsearch -G bitsearch

WORKDIR /app

COPY package.json ./
COPY --from=prod-deps /deps/node_modules ./node_modules
COPY --from=builder /build/dist ./dist
COPY scripts/docker-entrypoint.sh ./scripts/docker-entrypoint.sh

# Data directory for SQLite persistence (mount a volume here)
RUN chmod +x ./scripts/docker-entrypoint.sh \
  && mkdir -p data \
  && chown bitsearch:bitsearch data

EXPOSE 8097

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${APP_PORT:-8097}/healthz || exit 1

ENTRYPOINT ["./scripts/docker-entrypoint.sh"]
CMD ["node", "dist/server/main.js"]
