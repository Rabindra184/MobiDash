# ── Build stage ───────────────────────────────────────────────
FROM node:20-slim AS builder

RUN npm install -g pnpm@9

WORKDIR /app

COPY pnpm-workspace.yaml turbo.json package.json pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/node/package.json ./packages/node/

RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages/core/ ./packages/core/
COPY packages/node/ ./packages/node/

RUN pnpm --filter @xenon/core run build
RUN pnpm --filter @xenon/node run build

# ── Runtime stage ─────────────────────────────────────────────
FROM node:20-slim AS runtime

# Android: adb tools; iOS: usbmuxd (go-ios handled separately)
RUN apt-get update && apt-get install -y --no-install-recommends \
    android-tools-adb \
    ffmpeg \
    usbutils \
    curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

RUN npm install -g pnpm@9

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/node/package.json ./packages/node/

RUN pnpm install --frozen-lockfile --prod

COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/node/dist ./packages/node/dist
COPY packages/core/prisma ./packages/core/prisma

ENV DATABASE_URL="postgresql://placeholder:placeholder@localhost/placeholder"
RUN cd packages/core && npx prisma generate --schema=./prisma/schema.prisma

ENV XENON_APPIUM_PORT=4724
EXPOSE 4724

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "require('http').get('http://localhost:4724/xenon/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))" || exit 1

CMD ["node", "packages/node/dist/index.js"]
