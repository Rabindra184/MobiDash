# Xenon Orchestrator — Plan 4: Auth + OpenTelemetry + Docker

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Prerequisite:** Plans 1–3 must be complete. All three packages (`@xenon/core`, `@xenon/hub`, `@xenon/node`) must build successfully.

**Goal:** Wire up pre-shared token auth for Hub-Node and API key auth for test clients, add OpenTelemetry (traces + metrics + logs) across all three packages, and produce Docker images + compose files for both single-machine and multi-node deployments. Add trace context propagation from Hub to Node, CI/CD pipelines, and Docker healthcheck endpoints.

**Architecture:** Auth is Socket.io middleware on Hub (already partially wired in Plan 2). OTel SDK initialized as the first thing in Hub and Node entry points — before any other imports. Docker multi-stage builds: `node:20-slim` base, separate `hub.Dockerfile` and `node.Dockerfile`. Two compose files: `docker-compose.yml` (SQLite, single container) and `docker-compose.multi.yml` (PostgreSQL, Hub + Node(s)). Trace context propagated from Hub to Node via W3C TraceContext headers injected into ALLOCATE event payloads.

**Tech Stack:** `@opentelemetry/sdk-node`, `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/exporter-metrics-otlp-http`, Docker 24+, docker-compose v2, GitHub Actions

---

## File Map

```
xenon-orchestrator/
├── .github/
│   └── workflows/
│       ├── ci.yml                           ← PR checks (lint + build + test)
│       ├── integration.yml                  ← Nightly integration tests with PostgreSQL
│       ├── docker.yml                       ← Build + push Docker images on tag
│       └── release.yml                      ← NPM publish + GitHub Release on tag
├── packages/
│   ├── core/
│   │   └── src/
│   │       └── telemetry/
│   │           └── index.ts              ← OTel SDK init (shared between hub + node)
│   │                                        + trace context inject/extract helpers
│   ├── hub/
│   │   └── src/
│   │       ├── auth/
│   │       │   └── apiKeyMiddleware.ts   ← Express API key middleware
│   │       └── telemetry.ts             ← Hub OTel init entry (imported first in index.ts)
│   └── node/
│       └── src/
│           ├── telemetry.ts             ← Node OTel init entry
│           └── health/
│               └── healthServer.ts      ← Local HTTP health endpoint for Docker
└── docker/
    ├── hub.Dockerfile
    ├── node.Dockerfile
    ├── docker-compose.yml               ← single-machine, SQLite
    └── docker-compose.multi.yml         ← multi-node, PostgreSQL
```

---

## Task 1: OpenTelemetry SDK in `@xenon/core`

**Files:**
- Create: `packages/core/src/telemetry/index.ts`

- [ ] **Step 1: Add OTel dependencies to `packages/core/package.json`**

Add under `dependencies`:
```json
"@opentelemetry/sdk-node":                       "^0.52.0",
"@opentelemetry/exporter-trace-otlp-http":       "^0.52.0",
"@opentelemetry/exporter-metrics-otlp-http":     "^0.52.0",
"@opentelemetry/sdk-metrics":                    "^1.25.0",
"@opentelemetry/resources":                      "^1.25.0",
"@opentelemetry/semantic-conventions":           "^1.25.0",
"@opentelemetry/api":                            "^1.9.0"
```

Then run:
```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm install
```

- [ ] **Step 2: Create `packages/core/src/telemetry/index.ts`**

```typescript
import { NodeSDK }              from '@opentelemetry/sdk-node';
import { OTLPTraceExporter }    from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter }   from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { Resource }             from '@opentelemetry/resources';
import { SEMRESATTRS_SERVICE_NAME, SEMRESATTRS_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

let sdk: NodeSDK | null = null;

export interface TelemetryOptions {
  serviceName:    string;
  serviceVersion: string;
  otlpEndpoint?:  string;  // defaults to OTEL_EXPORTER_OTLP_ENDPOINT env var
}

export function initTelemetry(opts: TelemetryOptions): void {
  if (sdk) return;  // idempotent

  const endpoint = opts.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    // No endpoint configured — telemetry disabled, not an error
    return;
  }

  const resource = new Resource({
    [SEMRESATTRS_SERVICE_NAME]:    opts.serviceName,
    [SEMRESATTRS_SERVICE_VERSION]: opts.serviceVersion,
  });

  sdk = new NodeSDK({
    resource,
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
    metricReader:  new PeriodicExportingMetricReader({
      exporter:    new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
      exportIntervalMillis: 15_000,
    }),
  });

  sdk.start();
}

export async function shutdownTelemetry(): Promise<void> {
  if (sdk) {
    await sdk.shutdown();
    sdk = null;
  }
}
```

- [ ] **Step 3: Write a basic test**

```typescript
// packages/core/test/telemetry/telemetry.spec.ts  (mkdir -p packages/core/test/telemetry)
import { expect }          from 'chai';
import { initTelemetry, shutdownTelemetry } from '../../src/telemetry';

describe('Telemetry', () => {
  afterEach(async () => { await shutdownTelemetry(); });

  it('should not throw when OTLP endpoint is not configured', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    expect(() => initTelemetry({ serviceName: 'test', serviceVersion: '0.1.0' })).not.to.throw();
  });

  it('should be idempotent — calling twice does not throw', () => {
    expect(() => {
      initTelemetry({ serviceName: 'test', serviceVersion: '0.1.0' });
      initTelemetry({ serviceName: 'test', serviceVersion: '0.1.0' });
    }).not.to.throw();
  });
});
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "Telemetry"
```

Expected: PASS — 2 passing

- [ ] **Step 5: Export from core barrel**

In `packages/core/src/index.ts`, add at the bottom:

```typescript
// Telemetry
export { initTelemetry, shutdownTelemetry } from './telemetry';
```

- [ ] **Step 6: Build core**

```bash
pnpm run build
```

Expected: Compiles cleanly.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/telemetry/ packages/core/test/telemetry/ packages/core/src/index.ts packages/core/package.json
git commit -m "feat(core): add OpenTelemetry SDK init with OTLP trace + metric exporters"
```

---

## Task 2: Hub metrics instrumentation

**Files:**
- Create: `packages/hub/src/telemetry.ts`
- Modify: `packages/hub/src/index.ts` (import telemetry first)
- Modify: `packages/hub/src/allocation/DeviceAllocator.ts` (emit allocation duration)
- Modify: `packages/hub/src/node-registry/NodeRegistry.ts` (emit node count gauge)

- [ ] **Step 1: Create `packages/hub/src/telemetry.ts`**

```typescript
import { initTelemetry, shutdownTelemetry } from '@xenon/core';

// Re-export for use in index.ts shutdown
export { shutdownTelemetry };

export function startHubTelemetry(): void {
  initTelemetry({
    serviceName:    'xenon-hub',
    serviceVersion: process.env.npm_package_version ?? '0.0.0',
  });
}
```

- [ ] **Step 2: Add OTel metrics to `packages/hub/src/allocation/DeviceAllocator.ts`**

Add at the top of the file (after existing imports):

```typescript
import { metrics } from '@opentelemetry/api';

const meter             = metrics.getMeter('xenon-hub');
const allocationTimer   = meter.createHistogram('session.allocation.duration_ms', {
  description: 'Time from session request to device locked (ms)',
  unit:        'ms',
});
const queueDepthGauge   = meter.createObservableGauge('session.queue.depth', {
  description: 'Number of sessions currently in queue',
});
```

In the `allocate()` method, wrap the lock body with timing:

```typescript
async allocate(sessionId: string, capabilities: Record<string, unknown>): Promise<AllocationResult> {
  const start = Date.now();
  return lock.acquire('allocate', async () => {
    // ... existing code ...
    const result = /* existing result */;
    allocationTimer.record(Date.now() - start, { allocated: String(result.allocated) });
    return result;
  });
}
```

- [ ] **Step 3: Add node count metric to `packages/hub/src/node-registry/NodeRegistry.ts`**

Add after existing imports:

```typescript
import { metrics } from '@opentelemetry/api';
const meter          = metrics.getMeter('xenon-hub');
const nodeCountGauge = meter.createObservableGauge('node.count', {
  description: 'Number of live registered nodes',
});
```

In the constructor, register the observable:

```typescript
constructor(opts: Partial<NodeRegistryOptions> = {}) {
  super();
  this.opts = { /* ... */ };
  nodeCountGauge.addCallback((result) => {
    result.observe(this.nodes.size, { status: 'live' });
  });
}
```

- [ ] **Step 4: Update `packages/hub/src/index.ts` to init telemetry first**

Add these two lines as the VERY FIRST imports (before any other imports):

```typescript
// Telemetry MUST be initialized before any other imports
import { startHubTelemetry, shutdownTelemetry } from './telemetry';
startHubTelemetry();
```

In the `shutdown` function, add:
```typescript
await shutdownTelemetry();
```

- [ ] **Step 5: Build**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/hub
pnpm run build
```

Expected: Compiles cleanly. No TypeScript errors.

- [ ] **Step 6: Commit**

```bash
git add packages/hub/src/telemetry.ts packages/hub/src/allocation/DeviceAllocator.ts \
        packages/hub/src/node-registry/NodeRegistry.ts packages/hub/src/index.ts
git commit -m "feat(hub): add OTel metrics — allocation duration histogram, node count gauge"
```

---

## Task 3: Node metrics instrumentation

**Files:**
- Create: `packages/node/src/telemetry.ts`
- Modify: `packages/node/src/index.ts` (import telemetry first)
- Modify: `packages/node/src/stream/StreamManager.ts` (active process gauge)

- [ ] **Step 1: Create `packages/node/src/telemetry.ts`**

```typescript
import { initTelemetry, shutdownTelemetry } from '@xenon/core';
export { shutdownTelemetry };

export function startNodeTelemetry(): void {
  initTelemetry({
    serviceName:    'xenon-node',
    serviceVersion: process.env.npm_package_version ?? '0.0.0',
  });
}
```

- [ ] **Step 2: Add OTel metrics to `packages/node/src/stream/StreamManager.ts`**

Add after existing imports:

```typescript
import { metrics } from '@opentelemetry/api';
const meter              = metrics.getMeter('xenon-node');
const ffmpegActiveGauge  = meter.createObservableGauge('ffmpeg.active_processes', {
  description: 'Number of concurrent FFmpeg recording processes',
});
```

In the constructor, register the observable:

```typescript
constructor(private readonly opts: StreamManagerOptions) {
  ffmpegActiveGauge.addCallback((result) => {
    result.observe(this.active.size);
  });
}
```

- [ ] **Step 3: Add healing metrics to `packages/node/src/session/LocalSessionManager.ts`**

Add after existing imports:

```typescript
import { metrics } from '@opentelemetry/api';
const meter          = metrics.getMeter('xenon-node');
const healingCounter = meter.createCounter('healing.attempts', {
  description: 'Number of healing attempts per tier',
});
```

In `onFindElementFailed()`, after the heal call:

```typescript
const result = await this.deps.orchestrator.heal({ selector, sessionId, pageSource } as any);
if (result.healed && result.tier) {
  healingCounter.add(1, { tier: String(result.tier), success: 'true' });
} else {
  healingCounter.add(1, { tier: 'all', success: 'false' });
}
return result;
```

- [ ] **Step 4: Update `packages/node/src/index.ts` to init telemetry first**

Add these as the VERY FIRST two lines:

```typescript
import { startNodeTelemetry, shutdownTelemetry as shutdownOtel } from './telemetry';
startNodeTelemetry();
```

In the `shutdown` function, add:
```typescript
await shutdownOtel();
```

- [ ] **Step 5: Build**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm run build
```

Expected: Compiles cleanly.

- [ ] **Step 6: Commit**

```bash
git add packages/node/src/telemetry.ts packages/node/src/stream/StreamManager.ts \
        packages/node/src/session/LocalSessionManager.ts packages/node/src/index.ts
git commit -m "feat(node): add OTel metrics — ffmpeg active gauge, healing attempt counter"
```

---

## Task 4: API key middleware for REST endpoints

**Files:**
- Create: `packages/hub/src/auth/apiKeyMiddleware.ts`
- Create: `packages/hub/test/auth/apiKeyMiddleware.spec.ts`
- Modify: `packages/hub/src/routers/index.ts` (apply middleware when `isMultiNode`)

- [ ] **Step 1: Create test directory**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/hub/test/auth
```

- [ ] **Step 2: Write the failing test**

```typescript
// packages/hub/test/auth/apiKeyMiddleware.spec.ts
import { expect }            from 'chai';
import * as sinon            from 'sinon';
import { makeApiKeyMiddleware } from '../../src/auth/apiKeyMiddleware';
import type { Request, Response, NextFunction } from 'express';

function makeReq(headers: Record<string, string> = {}): Request {
  return { headers } as unknown as Request;
}

function makeRes(): { status: sinon.SinonStub; json: sinon.SinonStub } {
  const res: any = {};
  res.status = sinon.stub().returns(res);
  res.json   = sinon.stub().returns(res);
  return res;
}

describe('apiKeyMiddleware', () => {
  it('should call next() when no API key is required (single-machine mode)', () => {
    const middleware = makeApiKeyMiddleware(null);
    const next       = sinon.stub();
    middleware(makeReq() as any, makeRes() as any, next);
    expect(next.calledOnce).to.be.true;
  });

  it('should call next() when the correct API key is provided', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    middleware(makeReq({ 'x-xenon-api-key': 'my-key' }) as any, makeRes() as any, next);
    expect(next.calledOnce).to.be.true;
  });

  it('should return 401 when API key is missing', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    const res        = makeRes();
    middleware(makeReq() as any, res as any, next);
    expect(res.status.calledWith(401)).to.be.true;
    expect(next.called).to.be.false;
  });

  it('should return 401 when API key is wrong', () => {
    const middleware = makeApiKeyMiddleware('my-key');
    const next       = sinon.stub();
    const res        = makeRes();
    middleware(makeReq({ 'x-xenon-api-key': 'wrong-key' }) as any, res as any, next);
    expect(res.status.calledWith(401)).to.be.true;
    expect(next.called).to.be.false;
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/hub
pnpm test -- --grep "apiKeyMiddleware"
```

Expected: FAIL — `Cannot find module '../../src/auth/apiKeyMiddleware'`

- [ ] **Step 4: Create `packages/hub/src/auth/apiKeyMiddleware.ts`**

```typescript
import type { Request, Response, NextFunction, RequestHandler } from 'express';

export function makeApiKeyMiddleware(apiKey: string | null): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    // No API key configured — single-machine mode, allow all
    if (!apiKey) { next(); return; }

    const provided = req.headers['x-xenon-api-key'];
    if (provided === apiKey) { next(); return; }

    res.status(401).json({ error: 'Invalid or missing X-Xenon-Api-Key header' });
  };
}
```

- [ ] **Step 5: Apply middleware in `packages/hub/src/routers/index.ts`**

Update `mountRouters` to accept `apiKey`:

```typescript
import { makeApiKeyMiddleware } from '../auth/apiKeyMiddleware';

export function mountRouters(app: Application, deps: {
  nodeRegistry:  NodeRegistry;
  sessionRouter: SR;
  apiKey:        string | null;
}): void {
  const authMiddleware = makeApiKeyMiddleware(deps.apiKey);

  app.use('/xenon/health', healthRouter);  // health is always public
  app.use('/xenon/api/devices', authMiddleware, makeDeviceRouter(deps.nodeRegistry));
  app.use('/xenon/api/nodes',   authMiddleware, makeNodeRouter(deps.nodeRegistry));
  app.use('/xenon/api/session', authMiddleware, makeSessionRouter(deps.sessionRouter));
}
```

Update the `mountRouters` call in `packages/hub/src/server.ts`:

```typescript
mountRouters(app, { nodeRegistry, sessionRouter, apiKey: config.apiKey });
```

- [ ] **Step 6: Run test to verify it passes**

```bash
pnpm test -- --grep "apiKeyMiddleware"
```

Expected: PASS — 4 passing

- [ ] **Step 7: Commit**

```bash
git add packages/hub/src/auth/ packages/hub/test/auth/ packages/hub/src/routers/index.ts packages/hub/src/server.ts
git commit -m "feat(hub): add API key middleware for REST endpoints — no-op in single-machine mode"
```

---

## Task 5: Hub Dockerfile

**Files:**
- Create: `docker/hub.Dockerfile`

- [ ] **Step 1: Create `docker/hub.Dockerfile`**

```dockerfile
# ── Build stage ───────────────────────────────────────────────
FROM node:20-slim AS builder

RUN npm install -g pnpm@9

WORKDIR /app

# Copy workspace manifests first (layer caching)
COPY pnpm-workspace.yaml turbo.json package.json pnpm-lock.yaml ./
COPY packages/core/package.json  ./packages/core/
COPY packages/hub/package.json   ./packages/hub/

RUN pnpm install --frozen-lockfile

# Copy source
COPY tsconfig.base.json ./
COPY packages/core/  ./packages/core/
COPY packages/hub/   ./packages/hub/

# Build core first, then hub
RUN pnpm --filter @xenon/core run build
RUN pnpm --filter @xenon/hub  run build

# ── Runtime stage ─────────────────────────────────────────────
FROM node:20-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

RUN npm install -g pnpm@9

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/hub/package.json  ./packages/hub/

RUN pnpm install --frozen-lockfile --prod

COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/hub/dist  ./packages/hub/dist
COPY packages/core/prisma ./packages/core/prisma

# Generate Prisma client in runtime image
RUN cd packages/core && npx prisma generate --schema=./prisma/schema.prisma

ENV XENON_PORT=4723
EXPOSE 4723

CMD ["node", "packages/hub/dist/index.js"]
```

- [ ] **Step 2: Build and verify**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
docker build -f docker/hub.Dockerfile -t xenon/hub:local .
```

Expected: Build succeeds. Final image created.

- [ ] **Step 3: Smoke test the image**

```bash
docker run --rm -e DATABASE_URL="file:./test.db" -e XENON_DB_PROVIDER=sqlite -p 4723:4723 xenon/hub:local &
sleep 3
curl -s http://localhost:4723/xenon/health
# Expected: {"status":"ok","ts":"..."}
docker stop $(docker ps -q --filter ancestor=xenon/hub:local)
```

- [ ] **Step 4: Commit**

```bash
git add docker/hub.Dockerfile
git commit -m "feat(docker): add multi-stage hub.Dockerfile — node:20-slim runtime"
```

---

## Task 6: Node Dockerfile

**Files:**
- Create: `docker/node.Dockerfile`

- [ ] **Step 1: Create `docker/node.Dockerfile`**

```dockerfile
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

# Android: adb tools; iOS: usbmuxd (go-ios handled by npm package)
RUN apt-get update && apt-get install -y --no-install-recommends \
    android-tools-adb \
    ffmpeg \
    usbutils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

RUN npm install -g pnpm@9

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/node/package.json ./packages/node/

RUN pnpm install --frozen-lockfile --prod

COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/node/dist ./packages/node/dist

ENV XENON_APPIUM_PORT=4724
EXPOSE 4724

CMD ["node", "packages/node/dist/index.js"]
```

- [ ] **Step 2: Build and verify**

```bash
docker build -f docker/node.Dockerfile -t xenon/node:local .
```

Expected: Build succeeds.

- [ ] **Step 3: Commit**

```bash
git add docker/node.Dockerfile
git commit -m "feat(docker): add multi-stage node.Dockerfile with adb + ffmpeg"
```

---

## Task 7: docker-compose files

**Files:**
- Create: `docker/docker-compose.yml`
- Create: `docker/docker-compose.multi.yml`

- [ ] **Step 1: Create `docker/docker-compose.yml` (single-machine)**

```yaml
# Single-machine deployment — Hub + Node in one container, SQLite
# Usage: docker-compose -f docker/docker-compose.yml up
version: '3.9'

services:
  xenon:
    image: xenon/hub:latest
    build:
      context: ..
      dockerfile: docker/hub.Dockerfile
    environment:
      XENON_DB_PROVIDER: sqlite
      DATABASE_URL:      file:/data/xenon.db
      XENON_PORT:        "4723"
      XENON_DB_LOG:      "false"
    volumes:
      - xenon-data:/data
      - /dev/bus/usb:/dev/bus/usb   # Android USB (optional, Linux only)
    ports:
      - "4723:4723"
    restart: unless-stopped

volumes:
  xenon-data:
```

- [ ] **Step 2: Create `docker/docker-compose.multi.yml` (multi-node)**

```yaml
# Multi-node deployment — Hub + PostgreSQL + one or more Nodes
# Usage:
#   DB_PASSWORD=secret NODE_TOKEN=nodetoken API_KEY=apikey \
#   docker-compose -f docker/docker-compose.multi.yml up
version: '3.9'

services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_DB:       xenon
      POSTGRES_USER:     xenon
      POSTGRES_PASSWORD: ${DB_PASSWORD:?DB_PASSWORD is required}
    volumes:
      - postgres-data:/var/lib/postgresql/data
    healthcheck:
      test:     ["CMD-SHELL", "pg_isready -U xenon"]
      interval: 5s
      timeout:  5s
      retries:  5

  hub:
    image: xenon/hub:latest
    build:
      context: ..
      dockerfile: docker/hub.Dockerfile
    environment:
      XENON_DB_PROVIDER:      postgresql
      DATABASE_URL:           postgresql://xenon:${DB_PASSWORD}@postgres:5432/xenon
      XENON_PORT:             "4723"
      XENON_NODE_TOKEN:       ${NODE_TOKEN:?NODE_TOKEN is required}
      XENON_API_KEY:          ${API_KEY:?API_KEY is required}
      XENON_ALLOWED_ORIGINS:  ${XENON_ALLOWED_ORIGINS:-}
      OTEL_EXPORTER_OTLP_ENDPOINT: ${OTEL_ENDPOINT:-}
      OTEL_SERVICE_NAME:      xenon-hub
    depends_on:
      postgres:
        condition: service_healthy
    ports:
      - "4723:4723"
    restart: unless-stopped

  node-1:
    image: xenon/node:latest
    build:
      context: ..
      dockerfile: docker/node.Dockerfile
    environment:
      XENON_HUB_URL:    ws://hub:4723
      XENON_NODE_TOKEN: ${NODE_TOKEN}
      XENON_APPIUM_PORT: "4724"
      XENON_NODE_HOST:   node-1
      XENON_MAX_FFMPEG:  "5"
      OTEL_EXPORTER_OTLP_ENDPOINT: ${OTEL_ENDPOINT:-}
      OTEL_SERVICE_NAME: xenon-node-1
    depends_on:
      - hub
    volumes:
      - /dev/bus/usb:/dev/bus/usb  # Android USB (Linux only)
    privileged: true
    restart: unless-stopped

  # To add more nodes, copy node-1 block and change:
  # - service name: node-2
  # - XENON_NODE_HOST: node-2
  # - XENON_APPIUM_PORT: 4725 (or any unused port)

volumes:
  postgres-data:
```

- [ ] **Step 3: Verify single-machine compose**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
docker-compose -f docker/docker-compose.yml config
```

Expected: Valid compose config printed. No errors.

- [ ] **Step 4: Verify multi-node compose**

```bash
DB_PASSWORD=test NODE_TOKEN=token API_KEY=key \
docker-compose -f docker/docker-compose.multi.yml config
```

Expected: Valid compose config printed. No errors.

- [ ] **Step 5: Commit**

```bash
git add docker/docker-compose.yml docker/docker-compose.multi.yml
git commit -m "feat(docker): add single-machine and multi-node docker-compose files"
```

---

## Task 8: End-to-end smoke test (multi-node)

This task validates the entire stack works together: Hub + Node connecting, device registration, and the health endpoint responding.

- [ ] **Step 1: Build all images**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
docker build -f docker/hub.Dockerfile  -t xenon/hub:local  .
docker build -f docker/node.Dockerfile -t xenon/node:local .
```

- [ ] **Step 2: Start the multi-node stack**

```bash
DB_PASSWORD=testpass NODE_TOKEN=testtoken API_KEY=testkey \
docker-compose -f docker/docker-compose.multi.yml up -d
```

- [ ] **Step 3: Wait for Hub to be healthy**

```bash
for i in $(seq 1 10); do
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:4723/xenon/health)
  if [ "$STATUS" = "200" ]; then echo "Hub healthy"; break; fi
  echo "Waiting... ($i)"
  sleep 3
done
```

Expected: `Hub healthy` printed within 30 seconds.

- [ ] **Step 4: Verify Hub REST API with API key**

```bash
# Should succeed with correct API key
curl -s -H "X-Xenon-Api-Key: testkey" http://localhost:4723/xenon/api/nodes
# Expected: JSON array (may be empty if Node hasn't connected yet)

# Should fail without API key
STATUS=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:4723/xenon/api/nodes)
echo "Status without key: $STATUS"
# Expected: 401
```

- [ ] **Step 5: Verify Node appears in Hub node list**

```bash
sleep 10  # give Node time to register
curl -s -H "X-Xenon-Api-Key: testkey" http://localhost:4723/xenon/api/nodes | python3 -m json.tool
# Expected: JSON with one node entry containing nodeId, host, isDead: false
```

- [ ] **Step 6: Tear down**

```bash
DB_PASSWORD=testpass NODE_TOKEN=testtoken API_KEY=testkey \
docker-compose -f docker/docker-compose.multi.yml down -v
```

- [ ] **Step 7: Final commit**

```bash
git add .
git commit -m "chore: end-to-end smoke test validated — xenon-orchestrator v0.1.0 complete"
```

---

## Task 9: Trace context propagation (Hub -> Node)

The design spec says traceId flows through ALLOCATE events. Currently the OTel setup (see `src/services/TracingService.ts` in the main xenon repo) creates local traces with `startSessionSpan` / `startCommandSpan` but Node has no way to accept a parent trace from Hub. The existing `TracingService` uses `@opentelemetry/api` for span/context management but does not use W3C propagation to inject/extract context across process boundaries.

**Files:**
- Modify: `packages/core/src/telemetry/index.ts` (add inject/extract/createLinkedSpan helpers)
- Create: `packages/core/test/telemetry/traceContext.spec.ts`
- Modify: `packages/core/src/types.ts` (add `traceContext` to `AllocatePayload`)
- Modify: `packages/hub/src/routing/SessionRouter.ts` (inject trace context into ALLOCATE)
- Modify: `packages/node/src/hub/HubClient.ts` (extract trace context from ALLOCATE)
- Modify: `packages/core/src/index.ts` (export new helpers)

- [ ] **Step 1: Write the failing test for inject/extract round-trip**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/test/telemetry
```

```typescript
// packages/core/test/telemetry/traceContext.spec.ts
import { expect } from 'chai';
import { context, trace, SpanKind } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { SimpleSpanProcessor, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { propagation } from '@opentelemetry/api';
import { injectTraceContext, extractTraceContext, createLinkedSpan } from '../../src/telemetry';

describe('Trace context propagation', () => {
  let provider: NodeTracerProvider;
  let exporter: InMemorySpanExporter;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.register();
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });

  afterEach(async () => {
    await provider.shutdown();
  });

  it('should round-trip inject then extract — child span shares parent traceId', () => {
    const tracer = trace.getTracer('test');

    // Simulate Hub side: create a parent span and inject its context
    const parentSpan = tracer.startSpan('hub:allocate_session', { kind: SpanKind.SERVER });
    const parentCtx = trace.setSpan(context.active(), parentSpan);

    let carrier: Record<string, string> = {};
    context.with(parentCtx, () => {
      carrier = injectTraceContext();
    });

    parentSpan.end();

    // Carrier should contain W3C traceparent header
    expect(carrier).to.have.property('traceparent');
    expect(carrier['traceparent']).to.be.a('string');

    // Simulate Node side: extract context and create a child span
    const childSpan = createLinkedSpan('node:session_allocate', carrier);
    const childTraceId = childSpan.spanContext().traceId;
    const parentTraceId = parentSpan.spanContext().traceId;
    childSpan.end();

    // Child span must share the same traceId as parent
    expect(childTraceId).to.equal(parentTraceId);
  });

  it('should return empty carrier when no active span exists', () => {
    const carrier = injectTraceContext();
    // No active span — carrier may be empty or contain an invalid traceparent
    expect(carrier).to.be.an('object');
  });

  it('should create an independent span when carrier is empty', () => {
    const span = createLinkedSpan('orphan:span', {});
    expect(span).to.exist;
    expect(span.spanContext().traceId).to.be.a('string');
    span.end();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "Trace context propagation"
```

Expected: FAIL — `Cannot find module` or `injectTraceContext is not a function`

- [ ] **Step 3: Add trace context helpers to `packages/core/src/telemetry/index.ts`**

Add these imports at the top of the file (merge with existing imports):

```typescript
import { context, trace, propagation } from '@opentelemetry/api';
```

Add these functions after the existing `shutdownTelemetry` function:

```typescript
/**
 * Hub side: inject the current active span's trace context into a carrier object.
 * The carrier can be serialized and sent over the wire (e.g., in a Socket.io event payload).
 * Uses W3C TraceContext format (traceparent + tracestate headers).
 */
export function injectTraceContext(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

/**
 * Node side: extract trace context from a carrier object and return the
 * extracted OTel Context. Callers should use `context.with(extractedCtx, fn)`
 * to run code within the extracted context.
 */
export function extractTraceContext(carrier: Record<string, string>): import('@opentelemetry/api').Context {
  return propagation.extract(context.active(), carrier);
}

/**
 * Create a child span linked to the trace context carried in the given carrier.
 * This is the primary entry point for Node to continue a trace started by Hub.
 *
 * Usage:
 *   const span = createLinkedSpan('node:session_allocate', payload.traceContext);
 *   try { ... } finally { span.end(); }
 */
export function createLinkedSpan(name: string, carrier: Record<string, string>): import('@opentelemetry/api').Span {
  const extractedContext = propagation.extract(context.active(), carrier);
  const tracer = trace.getTracer('xenon');
  return tracer.startSpan(name, {}, extractedContext);
}
```

- [ ] **Step 4: Export new helpers from core barrel**

In `packages/core/src/index.ts`, update the telemetry export line:

```typescript
// Telemetry
export {
  initTelemetry,
  shutdownTelemetry,
  injectTraceContext,
  extractTraceContext,
  createLinkedSpan,
} from './telemetry';
```

- [ ] **Step 5: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "Trace context propagation"
```

Expected: PASS — 3 passing

- [ ] **Step 6: Update `AllocatePayload` interface in `@xenon/core`**

In `packages/core/src/types.ts`, find the `AllocatePayload` interface and add the `traceContext` field:

```typescript
export interface AllocatePayload {
  sessionId:     string;
  capabilities:  Record<string, unknown>;
  // ... existing fields ...
  traceContext:  Record<string, string>;  // W3C TraceContext headers from Hub
}
```

- [ ] **Step 7: Inject trace context in Hub's SessionRouter**

In `packages/hub/src/routing/SessionRouter.ts`, in the method that emits the ALLOCATE event to a Node:

```typescript
import { injectTraceContext } from '@xenon/core';

// Inside the allocate method, before emitting to Node:
const traceContext = injectTraceContext();
const payload: AllocatePayload = {
  sessionId,
  capabilities,
  // ... existing fields ...
  traceContext,
};
this.emitToNode(nodeId, 'ALLOCATE', payload);
```

- [ ] **Step 8: Extract trace context in Node's HubClient ALLOCATE handler**

In `packages/node/src/hub/HubClient.ts`, in the ALLOCATE event handler:

```typescript
import { createLinkedSpan } from '@xenon/core';

// Inside the ALLOCATE handler:
socket.on('ALLOCATE', async (payload: AllocatePayload) => {
  const span = createLinkedSpan('node:session_allocate', payload.traceContext ?? {});
  try {
    // ... existing allocation logic ...
    span.setAttributes({
      'xenon.session_id': payload.sessionId,
      'xenon.node_id':    this.nodeId,
    });
  } catch (err: any) {
    span.recordException(err);
    throw err;
  } finally {
    span.end();
  }
});
```

- [ ] **Step 9: Build all packages**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm run build
```

Expected: All three packages compile cleanly.

- [ ] **Step 10: Commit**

```bash
git add packages/core/src/telemetry/index.ts packages/core/src/index.ts \
        packages/core/src/types.ts packages/core/test/telemetry/traceContext.spec.ts \
        packages/hub/src/routing/SessionRouter.ts packages/node/src/hub/HubClient.ts
git commit -m "feat(core): add W3C trace context propagation — Hub injects into ALLOCATE, Node extracts and continues trace"
```

---

## Task 10: CI/CD Pipeline (GitHub Actions)

The main xenon repo currently has a single workflow (`.github/workflows/npm-publish.yml`) that publishes on version bump to main. The xenon-orchestrator monorepo needs its own dedicated workflows for CI, integration testing, Docker image builds, and releases.

**Files:**
- Create: `xenon-orchestrator/.github/workflows/ci.yml`
- Create: `xenon-orchestrator/.github/workflows/integration.yml`
- Create: `xenon-orchestrator/.github/workflows/docker.yml`
- Create: `xenon-orchestrator/.github/workflows/release.yml`

- [ ] **Step 1: Create workflow directories**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/.github/workflows
```

- [ ] **Step 2: Create `ci.yml` — runs on every PR**

```yaml
# .github/workflows/ci.yml
name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  lint-build-test:
    name: Lint, Build & Unit Test
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 9

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'pnpm'

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Lint
        run: pnpm turbo run lint

      - name: Build
        run: pnpm turbo run build

      - name: Unit tests
        run: pnpm turbo run test
```

- [ ] **Step 3: Create `integration.yml` — runs nightly**

```yaml
# .github/workflows/integration.yml
name: Integration Tests

on:
  schedule:
    # Run nightly at 03:00 UTC
    - cron: '0 3 * * *'
  workflow_dispatch: {}

jobs:
  integration:
    name: Integration Tests (PostgreSQL)
    runs-on: ubuntu-latest

    services:
      postgres:
        image: postgres:16-alpine
        env:
          POSTGRES_DB: xenon_test
          POSTGRES_USER: xenon
          POSTGRES_PASSWORD: testpassword
        ports:
          - 5432:5432
        options: >-
          --health-cmd "pg_isready -U xenon"
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5

    env:
      DATABASE_URL: postgresql://xenon:testpassword@localhost:5432/xenon_test
      XENON_DB_PROVIDER: postgresql

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 9

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'pnpm'

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build
        run: pnpm turbo run build

      - name: Run Prisma migrations
        run: pnpm --filter @xenon/core exec prisma migrate deploy

      - name: Integration tests
        run: pnpm turbo run test:integration
```

- [ ] **Step 4: Create `docker.yml` — runs on tag push (v*)**

```yaml
# .github/workflows/docker.yml
name: Docker Build & Push

on:
  push:
    tags:
      - 'v*'

permissions:
  contents: read
  packages: write

env:
  REGISTRY: ghcr.io

jobs:
  build-and-push:
    name: Build & Push Docker Images
    runs-on: ubuntu-latest
    strategy:
      matrix:
        include:
          - dockerfile: docker/hub.Dockerfile
            image: ghcr.io/${{ github.repository }}/hub
          - dockerfile: docker/node.Dockerfile
            image: ghcr.io/${{ github.repository }}/node

    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Extract tag version
        id: meta
        run: |
          TAG=${GITHUB_REF#refs/tags/}
          echo "tag=$TAG" >> $GITHUB_OUTPUT
          echo "version=${TAG#v}" >> $GITHUB_OUTPUT

      - name: Log in to GitHub Container Registry
        uses: docker/login-action@v3
        with:
          registry: ${{ env.REGISTRY }}
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}

      - name: Set up Docker Buildx
        uses: docker/setup-buildx-action@v3

      - name: Build and push
        uses: docker/build-push-action@v5
        with:
          context: .
          file: ${{ matrix.dockerfile }}
          push: true
          tags: |
            ${{ matrix.image }}:${{ steps.meta.outputs.tag }}
            ${{ matrix.image }}:latest
          cache-from: type=gha
          cache-to: type=gha,mode=max

  validate-compose:
    name: Validate Docker Compose Files
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Validate single-machine compose
        run: docker compose -f docker/docker-compose.yml config --quiet

      - name: Validate multi-node compose
        env:
          DB_PASSWORD: validate
          NODE_TOKEN: validate
          API_KEY: validate
        run: docker compose -f docker/docker-compose.multi.yml config --quiet
```

- [ ] **Step 5: Create `release.yml` — runs on tag push (v*)**

```yaml
# .github/workflows/release.yml
name: Release

on:
  push:
    tags:
      - 'v*'

permissions:
  contents: write
  id-token: write

jobs:
  release:
    name: Publish to NPM & Create GitHub Release
    runs-on: ubuntu-latest

    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 0  # full history for changelog generation

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 9

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
          cache: 'pnpm'
          registry-url: 'https://registry.npmjs.org'

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build all packages
        run: pnpm turbo run build

      - name: Run tests
        run: pnpm turbo run test

      - name: Extract tag version
        id: meta
        run: |
          TAG=${GITHUB_REF#refs/tags/}
          echo "tag=$TAG" >> $GITHUB_OUTPUT
          echo "version=${TAG#v}" >> $GITHUB_OUTPUT

      - name: Publish @xenon/core to NPM
        run: pnpm --filter @xenon/core publish --access public --no-git-checks
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}

      - name: Publish @xenon/hub to NPM
        run: pnpm --filter @xenon/hub publish --access public --no-git-checks
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}

      - name: Publish @xenon/node to NPM
        run: pnpm --filter @xenon/node publish --access public --no-git-checks
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}

      - name: Generate changelog
        id: changelog
        run: |
          PREV_TAG=$(git describe --tags --abbrev=0 HEAD^ 2>/dev/null || echo "")
          if [ -n "$PREV_TAG" ]; then
            CHANGELOG=$(git log --pretty=format:"- %s (%h)" "$PREV_TAG"..HEAD)
          else
            CHANGELOG=$(git log --pretty=format:"- %s (%h)" HEAD~20..HEAD)
          fi
          # Write to file to avoid multiline issues
          echo "$CHANGELOG" > /tmp/changelog.txt

      - name: Create GitHub Release
        uses: softprops/action-gh-release@v2
        with:
          tag_name: ${{ steps.meta.outputs.tag }}
          name: Release ${{ steps.meta.outputs.tag }}
          body_path: /tmp/changelog.txt
          draft: false
          prerelease: ${{ contains(steps.meta.outputs.tag, '-') }}
```

- [ ] **Step 6: Verify workflow YAML syntax**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
for f in .github/workflows/*.yml; do
  echo "Validating $f..."
  python3 -c "import yaml; yaml.safe_load(open('$f'))" && echo "  OK" || echo "  INVALID"
done
```

Expected: All four files print `OK`.

- [ ] **Step 7: Commit**

```bash
git add .github/workflows/ci.yml .github/workflows/integration.yml \
        .github/workflows/docker.yml .github/workflows/release.yml
git commit -m "ci: add GitHub Actions workflows — CI, nightly integration, Docker build, and NPM release"
```

---

## Task 11: Healthcheck endpoints improvements

Both Dockerfiles need `HEALTHCHECK` instructions so Docker can monitor container health. The Hub already has `/xenon/health` exposed via Express. The Node package runs Appium (no HTTP server of its own), so it needs a lightweight local health endpoint for Docker to probe.

**Files:**
- Modify: `docker/hub.Dockerfile` (add HEALTHCHECK instruction)
- Modify: `docker/node.Dockerfile` (add curl + HEALTHCHECK instruction)
- Create: `packages/node/src/health/healthServer.ts`
- Create: `packages/node/test/health/healthServer.spec.ts`
- Modify: `packages/node/src/index.ts` (start health server)

- [ ] **Step 1: Write failing test for Node health server**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node/test/health
```

```typescript
// packages/node/test/health/healthServer.spec.ts
import { expect } from 'chai';
import http from 'node:http';
import { startHealthServer, stopHealthServer } from '../../src/health/healthServer';

function httpGet(url: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode!, body }));
    }).on('error', reject);
  });
}

describe('Node healthServer', () => {
  const port = 9876;

  afterEach(async () => {
    await stopHealthServer();
  });

  it('should respond 200 with {"status":"ok"} on /xenon/health', async () => {
    await startHealthServer(port);
    const { statusCode, body } = await httpGet(`http://localhost:${port}/xenon/health`);
    expect(statusCode).to.equal(200);
    const parsed = JSON.parse(body);
    expect(parsed).to.have.property('status', 'ok');
    expect(parsed).to.have.property('ts');
  });

  it('should respond 404 on unknown paths', async () => {
    await startHealthServer(port);
    const { statusCode } = await httpGet(`http://localhost:${port}/unknown`);
    expect(statusCode).to.equal(404);
  });

  it('should be idempotent — calling startHealthServer twice does not throw', async () => {
    await startHealthServer(port);
    await startHealthServer(port);  // should not throw or bind again
    const { statusCode } = await httpGet(`http://localhost:${port}/xenon/health`);
    expect(statusCode).to.equal(200);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "Node healthServer"
```

Expected: FAIL — `Cannot find module '../../src/health/healthServer'`

- [ ] **Step 3: Create `packages/node/src/health/healthServer.ts`**

```typescript
import http from 'node:http';

let server: http.Server | null = null;

/**
 * Start a minimal HTTP health server on the given port.
 * This provides a Docker HEALTHCHECK endpoint for the Node container,
 * which does not otherwise expose an HTTP server.
 */
export async function startHealthServer(port: number): Promise<void> {
  if (server) return;  // idempotent

  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.url === '/xenon/health' && req.method === 'GET') {
        const body = JSON.stringify({ status: 'ok', ts: new Date().toISOString() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(port, () => {
      resolve();
    });
  });
}

/**
 * Gracefully stop the health server.
 */
export async function stopHealthServer(): Promise<void> {
  if (!server) return;
  return new Promise((resolve) => {
    server!.close(() => {
      server = null;
      resolve();
    });
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "Node healthServer"
```

Expected: PASS — 3 passing

- [ ] **Step 5: Start health server in Node entry point**

In `packages/node/src/index.ts`, add after existing imports (but after telemetry init):

```typescript
import { startHealthServer, stopHealthServer } from './health/healthServer';

// Start Docker health endpoint on XENON_HEALTH_PORT (default: 9090)
const healthPort = parseInt(process.env.XENON_HEALTH_PORT ?? '9090', 10);
startHealthServer(healthPort);
```

In the `shutdown` function, add:

```typescript
await stopHealthServer();
```

- [ ] **Step 6: Add HEALTHCHECK to `docker/hub.Dockerfile`**

Add before the `CMD` line in the runtime stage:

```dockerfile
# Install curl for healthcheck
RUN apt-get update && apt-get install -y --no-install-recommends curl \
  && rm -rf /var/lib/apt/lists/*

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl -f http://localhost:${XENON_PORT}/xenon/health || exit 1
```

The full runtime stage `RUN` for apt-get should be merged into a single layer:

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl \
    curl \
  && rm -rf /var/lib/apt/lists/*
```

Then add before `CMD`:

```dockerfile
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl -f http://localhost:${XENON_PORT}/xenon/health || exit 1
```

- [ ] **Step 7: Add HEALTHCHECK to `docker/node.Dockerfile`**

Add `curl` to the existing apt-get install in the runtime stage:

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends \
    android-tools-adb \
    ffmpeg \
    usbutils \
    curl \
  && rm -rf /var/lib/apt/lists/*
```

Add the health port env and HEALTHCHECK before `CMD`:

```dockerfile
ENV XENON_HEALTH_PORT=9090
EXPOSE 9090

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD curl -f http://localhost:${XENON_HEALTH_PORT}/xenon/health || exit 1
```

- [ ] **Step 8: Update docker-compose.multi.yml with Node health port**

In `docker/docker-compose.multi.yml`, add the health port env to the node-1 service:

```yaml
  node-1:
    # ... existing config ...
    environment:
      # ... existing env vars ...
      XENON_HEALTH_PORT: "9090"
```

- [ ] **Step 9: Build and verify both images**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
docker build -f docker/hub.Dockerfile  -t xenon/hub:local  .
docker build -f docker/node.Dockerfile -t xenon/node:local .
```

Expected: Both builds succeed.

- [ ] **Step 10: Verify Docker health status**

```bash
# Run Hub and check health status
docker run -d --name xenon-hub-health-test \
  -e DATABASE_URL="file:./test.db" \
  -e XENON_DB_PROVIDER=sqlite \
  -p 4723:4723 \
  xenon/hub:local

# Wait for container to become healthy
for i in $(seq 1 10); do
  HEALTH=$(docker inspect --format='{{.State.Health.Status}}' xenon-hub-health-test 2>/dev/null)
  if [ "$HEALTH" = "healthy" ]; then echo "Hub container healthy"; break; fi
  echo "Waiting for healthy status... ($i) current=$HEALTH"
  sleep 5
done

docker stop xenon-hub-health-test && docker rm xenon-hub-health-test
```

Expected: Container reaches `healthy` status within 60 seconds.

- [ ] **Step 11: Commit**

```bash
git add packages/node/src/health/ packages/node/test/health/ packages/node/src/index.ts \
        docker/hub.Dockerfile docker/node.Dockerfile docker/docker-compose.multi.yml
git commit -m "feat(docker): add HEALTHCHECK to both Dockerfiles — Node gets local HTTP health endpoint"
```

---

## Self-Review Checklist

**Spec coverage:**
- [x] OpenTelemetry SDK in `@xenon/core` — Task 1
- [x] Hub OTel metrics: allocation histogram, node count gauge — Task 2
- [x] Node OTel metrics: FFmpeg gauge, healing counter — Task 3
- [x] API key middleware (no-op in single-machine) — Task 4
- [x] Hub Dockerfile (multi-stage, node:20-slim) — Task 5
- [x] Node Dockerfile (with adb + ffmpeg) — Task 6
- [x] Single-machine docker-compose (SQLite) — Task 7
- [x] Multi-node docker-compose (PostgreSQL) — Task 7
- [x] End-to-end smoke test — Task 8
- [x] Trace context propagation Hub -> Node (W3C TraceContext via ALLOCATE payload) — Task 9
- [x] CI/CD Pipeline: ci.yml (PR lint/build/test), integration.yml (nightly + PostgreSQL), docker.yml (tag push image build to GHCR), release.yml (tag push NPM publish + GitHub Release) — Task 10
- [x] Docker HEALTHCHECK for Hub (curl /xenon/health) — Task 11
- [x] Docker HEALTHCHECK for Node (local HTTP health server on port 9090) — Task 11

**Placeholder scan:** None found.

**Type consistency:**
- `initTelemetry` / `shutdownTelemetry` exported from `@xenon/core` in Task 1, used in `hub/src/telemetry.ts` (Task 2) and `node/src/telemetry.ts` (Task 3) — OK
- `makeApiKeyMiddleware(config.apiKey)` — `config.apiKey` is `string | null` from Plan 2 Task 2; middleware accepts `string | null` — OK
- `mountRouters` gains `apiKey` parameter in Task 4 — must match call in `server.ts` (also updated in Task 4) — OK
- `injectTraceContext` / `extractTraceContext` / `createLinkedSpan` exported from `@xenon/core` in Task 9, used in Hub's `SessionRouter` and Node's `HubClient` — OK
- `AllocatePayload.traceContext` is `Record<string, string>` — matches inject return type and extract parameter type — OK
- Node's ALLOCATE handler uses `payload.traceContext ?? {}` for backward compatibility with payloads that predate this field — OK
- `startHealthServer` / `stopHealthServer` exported from `packages/node/src/health/healthServer.ts` in Task 11, used in `packages/node/src/index.ts` — OK
- `XENON_HEALTH_PORT` env var defaults to `9090` in code and Dockerfile — OK

**CI/CD consistency:**
- `ci.yml` uses pnpm 9 + Node 20 — matches monorepo requirements — OK
- `integration.yml` uses postgres:16-alpine — matches docker-compose.multi.yml postgres version — OK
- `docker.yml` pushes to `ghcr.io` — uses `GITHUB_TOKEN` (no extra secrets needed) — OK
- `release.yml` uses `NPM_TOKEN` secret — matches existing xenon repo pattern from `.github/workflows/npm-publish.yml` — OK
- `release.yml` runs tests before publishing — safety gate — OK

**Existing TracingService compatibility:**
- The existing `src/services/TracingService.ts` in the main xenon repo uses `@opentelemetry/api` for local spans (`startSessionSpan`, `startCommandSpan`) but does not propagate context across processes — Task 9 fills this gap for the orchestrator monorepo — OK
- The existing TracingService uses `trace.getTracer('xenon-core')` — the new `createLinkedSpan` uses `trace.getTracer('xenon')` to distinguish orchestrator spans — OK
