# Xenon Orchestrator — Design Document

**Status:** Validated  
**Date:** 2026-04-10  
**Authors:** Rabindra Biswal + Claude Code

> **Historical.** This is the original April 2026 design and is kept as written. Much of it no
> longer describes the system: the TypeScript Node (`@xenon/node`, `docker/node.Dockerfile`),
> Socket.io, the in-memory allocator and session router, and tables such as `PendingSession` were
> retired in 0.2.0 (XEN-070, `CHANGELOG.md`). For the current system read `AGENTS.md`,
> `docs/spec/architecture.md` and `docs/adr/`.

---

## Understanding Summary

- **What:** A standalone Orchestrator product (`xenon-orchestrator`) built alongside the existing Xenon Appium plugin — not replacing it
- **Why:** The existing plugin hits hard limits at scale — SQLite write contention, 10-minute Node failure detection, in-memory session queues lost on restart, no distributed crash recovery
- **Who:** DevOps/Platform teams running large device farms (10–500+ devices); QA Leads wanting simple single-machine setup that scales out when needed; test engineers who just point existing Appium tests at the Hub URL
- **Key constraints:** Wraps Appium (does not replace it); SQLite for single-machine, PostgreSQL for multi-node; Hub-owned device allocation; WebSocket for all real-time communication; fail fast on Node crash
- **Non-goals:** Replacing the existing plugin; Appium-agnostic routing; multi-Hub active-active HA; transparent session reassignment on crash; MySQL/other DB support

---

## Assumptions

1. `@xenon/core` contains device interfaces, session types, WebSocket event contracts, healing logic, and the Prisma schema
2. A single Hub process runs per deployment — no active-active Hub
3. Nodes register automatically on startup via WebSocket to Hub
4. Existing plugin codebase is the source to refactor from — not a greenfield rewrite
5. OpenTelemetry (traces, metrics, logs) is included from day one
6. Docker/docker-compose is the primary delivery mechanism
7. Self-healing runs on the Node (where Appium executes commands), not the Hub
8. Pre-shared token auth is skipped in single-machine mode for zero-friction local use
9. Test clients talk directly to Node's Appium server after Hub allocates a session
10. Hub DB never stores command-level logs — only Node local SQLite does

---

## Decision Log

| #   | Decision                                                               | Alternatives Considered                         | Why                                                                     |
| --- | ---------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------- |
| 1   | Build parallel Orchestrator product                                    | Improve plugin only; Replace plugin entirely    | Plugin hits hard limits at scale; existing plugin users unaffected      |
| 2   | Tiered deployment: single-machine → full distributed, same product     | Enterprise-only; Two separate products          | Lowers adoption barrier; start simple, scale when needed                |
| 3   | Orchestrator wraps Appium, doesn't replace it                          | Replace WebDriver layer; Appium-agnostic router | Appium handles all driver complexity; test clients unchanged            |
| 4   | Three packages: `@xenon/core`, `@xenon/hub`, `@xenon/node`             | Hub+Node with duplicated logic; Single package  | Shared types prevent Hub-Node contract drift; nodes don't ship Hub code |
| 5   | PostgreSQL default, SQLite for single-machine                          | PostgreSQL only; DB-agnostic                    | Zero infra for local use; PostgreSQL enforced for multi-node            |
| 6   | WebSocket (Socket.io) namespaced `/nodes` and `/dashboard`             | gRPC for Hub-Node; REST+SSE                     | Bidirectional by nature; no HTTP/2 proxy issues; familiar from plugin   |
| 7   | Hub-owned allocation with in-memory lock                               | PostgreSQL advisory locks; Redis Redlock        | Single Hub = single allocator = no distributed lock needed              |
| 8   | Fail fast on Node crash (15s detection)                                | Grace period + retry; Transparent reassignment  | Sessions are stateful; honest failure better than false resilience      |
| 9   | Self-healing in `@xenon/core`, runs on Node                            | Hub-side healing; Plugin-only                   | Healing intercepts commands at execution time — Node's domain           |
| 10  | Pre-shared token (Hub-Node), API key (clients), skipped single-machine | No auth; OAuth; mTLS                            | Right security level for internal service; zero friction locally        |
| 11  | Incremental refactor from existing plugin                              | Clean rewrite; Plugin-as-Node adapter           | Reuses battle-tested device managers and healing; lower risk            |
| 12  | OpenTelemetry from day one, OTLP export, no vendor lock-in             | Bolt on later; Pick one vendor                  | Observability is a core requirement; retrofitting is expensive          |
| 13  | Test clients talk directly to Node Appium after allocation             | Hub proxies all WebDriver commands              | Hub becomes bottleneck if it proxies; cleaner architecture              |

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│                    Test Client                          │
│         (existing Appium tests, zero changes)          │
└────────────────────┬────────────────────────────────────┘
                     │ POST /xenon/api/session
                     ▼
┌─────────────────────────────────────────────────────────┐
│                   @xenon/hub                            │
│                                                         │
│  ┌─────────────────┐   ┌──────────────────────────┐    │
│  │  SessionRouter  │   │     NodeRegistry          │    │
│  │  REST API       │   │  heartbeat every 5s       │    │
│  │  Queue (PG)     │   │  3 misses = Node dead     │    │
│  └────────┬────────┘   └──────────────────────────┘    │
│           │                                             │
│  ┌────────▼────────┐   ┌──────────────────────────┐    │
│  │ DeviceAllocator │   │   React Dashboard         │    │
│  │ in-memory lock  │   │   Socket.io /dashboard    │    │
│  │ PostgreSQL state│   └──────────────────────────┘    │
│  └────────┬────────┘                                    │
│           │ HubEvents.ALLOCATE                          │
│           │ Socket.io /nodes namespace                  │
└───────────┼─────────────────────────────────────────────┘
            │
     ┌──────▼───────────────────────────────────┐
     │              @xenon/node                 │
     │                                          │
     │  ┌──────────────┐  ┌──────────────────┐ │
     │  │  HubClient   │  │ LocalDeviceWatcher│ │
     │  │  WebSocket   │  │ Android + iOS     │ │
     │  │  reconnects  │  │ per-device timeout│ │
     │  └──────┬───────┘  └──────────────────┘ │
     │         │                                │
     │  ┌──────▼───────┐  ┌──────────────────┐ │
     │  │LocalSession  │  │  StreamManager   │ │
     │  │Manager       │  │  FFmpeg (max 10) │ │
     │  │HealingOrch.  │  │  PID registry    │ │
     │  └──────┬───────┘  └──────────────────┘ │
     │         │                                │
     │  ┌──────▼───────┐                        │
     │  │Appium Server │                        │
     │  │(local port)  │                        │
     │  └──────────────┘                        │
     └──────────────────────────────────────────┘
            ▲
            │ WebDriver commands directly
            │ (after Hub returns nodeUrl)
     Test Client
```

---

## Repository & Package Structure

```
xenon-orchestrator/               ← new monorepo (separate repo)
├── packages/
│   ├── core/                     ← @xenon/core
│   │   ├── src/
│   │   │   ├── device-managers/  (ported from plugin, bugs fixed)
│   │   │   │   ├── AndroidDeviceManager.ts
│   │   │   │   ├── IOSDeviceManager.ts
│   │   │   │   ├── android/
│   │   │   │   └── ios/
│   │   │   ├── healing/          (ported from plugin)
│   │   │   │   ├── HealingOrchestrator.ts
│   │   │   │   ├── FuzzyXmlHealingProvider.ts
│   │   │   │   ├── OcrHealingProvider.ts
│   │   │   │   ├── VisualAiHealingProvider.ts
│   │   │   │   ├── LlmHealingProvider.ts
│   │   │   │   └── HealEtalonService.ts
│   │   │   ├── events/           (typed WebSocket contracts — NEW)
│   │   │   │   └── index.ts
│   │   │   ├── interfaces/       (IDevice, ISession, INode — extended)
│   │   │   ├── enums/
│   │   │   └── prisma/           (shared schema — single source of truth)
│   │   └── package.json
│   │
│   ├── hub/                      ← @xenon/hub
│   │   ├── src/
│   │   │   ├── allocation/       (DeviceAllocator — Hub-owned)
│   │   │   ├── node-registry/    (NodeRegistry + heartbeat monitor)
│   │   │   ├── session/          (SessionRouter, queue)
│   │   │   ├── routers/          (REST API)
│   │   │   ├── dashboard/        (WebSocket broadcaster /dashboard)
│   │   │   └── web/              (React dashboard, Vite build)
│   │   └── package.json
│   │
│   └── node/                     ← @xenon/node
│       ├── src/
│       │   ├── hub-client/       (WebSocket client → Hub /nodes)
│       │   ├── appium/           (Appium server wrapper)
│       │   ├── session/          (LocalSessionManager)
│       │   └── stream/           (StreamManager — FFmpeg, MJPEG)
│       └── package.json
│
├── docker/
│   ├── hub.Dockerfile
│   ├── node.Dockerfile
│   ├── docker-compose.yml        (single-machine, SQLite)
│   └── docker-compose.multi.yml  (multi-node, PostgreSQL)
├── turbo.json                    (build order: core → hub + node parallel)
└── pnpm-workspace.yaml
```

**Build order (Turborepo):** `@xenon/core` → `@xenon/hub` and `@xenon/node` in parallel.

Each package independently publishable to npm. Versioned together (same semver).

---

## `@xenon/core`

No Express, no Socket.io server, no Appium dependency. Pure shared logic and contracts.

### WebSocket Event Contracts

```typescript
// events/index.ts — single source of truth for all Hub-Node messages
export const NodeEvents = {
  REGISTER: 'node:register',
  HEARTBEAT: 'node:heartbeat',
  DEVICE_UPDATE: 'node:device_update',
  SESSION_STARTED: 'node:session_started',
  SESSION_ENDED: 'node:session_ended',
  DEVICE_STREAM: 'node:device_stream',
} as const;

export const HubEvents = {
  ALLOCATE: 'hub:allocate',
  RELEASE: 'hub:release',
  NODE_ACK: 'hub:node_ack',
  NODE_REJECTED: 'hub:node_rejected',
} as const;

// Typed payloads for each event
export interface AllocatePayload {
  sessionId: string;
  deviceUdid: string;
  capabilities: Record<string, unknown>;
  traceId: string; // OpenTelemetry trace propagation
}

export interface SessionStartedPayload {
  sessionId: string;
  appiumSessionId: string;
  appiumUrl: string;
}
```

### Bugs Fixed During Port

| Bug                                                              | Fix                                          |
| ---------------------------------------------------------------- | -------------------------------------------- |
| `Promise.all()` in device discovery — one slow device stalls all | Per-device 10s timeout with `Promise.race()` |
| FFmpeg PIDs not tracked → zombie on crash                        | Process registry array, killed on SIGTERM    |
| `go-ios` / `iproxy` not cleaned up                               | Explicit PID tracking in `ProcessRegistry`   |
| `latestFrame` buffer never cleared on stream stop                | Cleared in `stopStream()`                    |

---

## `@xenon/hub`

### Startup Sequence

```
1. Validate config (DB provider, token, port)
2. Run Prisma migrations
3. Start Express + Socket.io server
4. Start NodeRegistry (heartbeat monitor, 5s interval)
5. Start DeviceAllocator (in-memory async-lock)
6. Serve React dashboard at /xenon/
7. Expose REST API at /xenon/api/
8. Initialize OpenTelemetry (OTLP exporter)
```

### DeviceAllocator

```typescript
class DeviceAllocator {
  private lock = new AsyncLock();

  async allocate(capabilities: Capabilities): Promise<AllocationResult> {
    return this.lock.acquire('allocation', async () => {
      // 1. Query devices: platform match → version match → least recently used
      const device = await prisma.device.findFirst({
        where: { platform, status: 'FREE', node: { status: 'ONLINE' } },
        orderBy: { lastUsedAt: 'asc' },
      });

      if (!device) {
        // Persist to queue — survives Hub restart
        await prisma.pendingSession.create({ data: { capabilities, timeoutAt } });
        return { queued: true };
      }

      // 2. Mark busy atomically
      await prisma.device.update({
        where: { id: device.id },
        data: { status: 'BUSY' },
      });

      // 3. Emit to Node
      this.io.to(device.nodeSocketId).emit(HubEvents.ALLOCATE, payload);
      return { allocated: true, device };
    });
  }
}
```

### NodeRegistry

```typescript
class NodeRegistry {
  // Heartbeat monitor — runs every 5s
  private checkHeartbeats() {
    const now = Date.now();
    for (const [socketId, node] of this.nodes) {
      const elapsed = now - node.lastHeartbeat;
      if (elapsed > 15_000) {
        // 3 missed heartbeats × 5s = 15s
        this.declareNodeDead(socketId, node);
      }
    }
  }

  private async declareNodeDead(socketId: string, node: NodeRecord) {
    // 1. Mark Node DEAD in DB
    await prisma.node.update({ where: { id: node.id }, data: { status: 'DEAD' } });

    // 2. Mark all Node's devices OFFLINE
    await prisma.device.updateMany({
      where: { nodeId: node.id },
      data: { status: 'OFFLINE' },
    });

    // 3. Fail all active sessions on this Node
    const activeSessions = await prisma.session.findMany({
      where: { nodeId: node.id, status: { in: ['ALLOCATED', 'RUNNING'] } },
    });
    for (const session of activeSessions) {
      await prisma.session.update({
        where: { id: session.id },
        data: { status: 'FAILED', failReason: 'Node unreachable', endedAt: new Date() },
      });
    }

    // 4. Broadcast to dashboard
    this.dashboard.emit('node:dead', { nodeId: node.id, host: node.host });

    // 5. Re-evaluate queue
    this.allocator.processQueue();
  }
}
```

---

## `@xenon/node`

### Startup Sequence

```
1. Validate config (HUB_URL, token, Appium port)
2. Start local device discovery (Android + iOS)
3. Start Appium server on configured port
4. Initialize OpenTelemetry
5. Connect to Hub via WebSocket /nodes namespace (send token)
6. Send REGISTER event with { nodeId, host, port, devices }
7. Begin heartbeat loop (every 5s)
8. Listen for HubEvents.ALLOCATE / HubEvents.RELEASE
```

### HubClient — Reconnect Strategy

```typescript
class HubClient {
  private outboundQueue: Event[] = []; // flushed on reconnect

  connect() {
    this.socket = io(HUB_URL, {
      auth: { token: XENON_NODE_TOKEN },
      reconnectionDelay: 1000,
      reconnectionDelayMax: 30_000,
      reconnectionAttempts: Infinity,
    });

    this.socket.on('connect', () => {
      this.flushQueue(); // replay missed events
      this.registerWithHub(); // re-register after reconnect
    });
  }
}
```

### Standalone Mode

When `XENON_HUB_URL` is not set, Node runs as self-contained — no Hub connection, local SQLite, identical behavior to existing plugin. This is the zero-infrastructure path.

---

## Session Lifecycle Flow

```
Test Client                    Hub                         Node
    │                           │                            │
    │  POST /xenon/api/session   │                            │
    │  { capabilities }         │                            │
    │──────────────────────────>│                            │
    │                           │ acquire in-memory lock     │
    │                           │ find matching device       │
    │                           │ mark device BUSY in DB     │
    │                           │                            │
    │                           │  HubEvents.ALLOCATE        │
    │                           │  { deviceUdid, sessionId,  │
    │                           │    traceId }               │
    │                           │───────────────────────────>│
    │                           │                            │ start Appium session
    │                           │                            │ on target device
    │                           │  NodeEvents.SESSION_STARTED│
    │                           │  { appiumUrl, sessionId }  │
    │                           │<───────────────────────────│
    │                           │ release lock               │
    │                           │ persist session in DB      │
    │  { sessionId, nodeUrl }   │                            │
    │<──────────────────────────│                            │
    │                           │                            │
    │  WebDriver commands directly to nodeUrl               │
    │──────────────────────────────────────────────────────>│
    │                           │                            │ execute command
    │                           │                            │ healing if needed
    │  command response         │                            │
    │<──────────────────────────────────────────────────────│
    │                           │                            │
    │  DELETE /session/{id}     │                            │
    │──────────────────────────────────────────────────────>│
    │                           │  NodeEvents.SESSION_ENDED  │
    │                           │<───────────────────────────│
    │                           │ mark device FREE in DB     │
    │                           │ process queue              │
```

**Node crash flow:**

```
Hub heartbeat: 3 missed (15s elapsed)
→ Node marked DEAD
→ All Node devices marked OFFLINE
→ All active sessions marked FAILED with reason "Node unreachable"
→ Dashboard notified
→ Queue re-evaluated against remaining live Nodes
→ Test clients receive WebDriver connection error (honest signal)
```

---

## Database Schema

### Hub Schema (PostgreSQL)

```prisma
datasource db {
  provider = env("XENON_DB_PROVIDER") // "postgresql" | "sqlite"
  url      = env("DATABASE_URL")
}

model Node {
  id            String     @id @default(uuid())
  host          String     @unique
  status        NodeStatus // ONLINE | OFFLINE | DEAD
  lastHeartbeat DateTime
  connectedAt   DateTime
  devices       Device[]
  sessions      Session[]
}

model Device {
  id         String       @id @default(uuid())
  udid       String
  nodeId     String
  node       Node         @relation(fields: [nodeId], references: [id])
  platform   Platform     // ANDROID | IOS
  version    String
  name       String
  status     DeviceStatus // FREE | BUSY | OFFLINE | BLOCKED
  lastUsedAt DateTime?
  sessions   Session[]

  @@unique([udid, nodeId])
  @@index([platform, status])    // allocation query
  @@index([nodeId, status])      // crash cleanup
}

model Session {
  id           String        @id @default(uuid())
  nodeId       String
  deviceId     String
  node         Node          @relation(fields: [nodeId], references: [id])
  device       Device        @relation(fields: [deviceId], references: [id])
  status       SessionStatus // PENDING | ALLOCATED | RUNNING | PASSED | FAILED
  capabilities Json
  appiumUrl    String?
  failReason   String?
  createdAt    DateTime      @default(now())
  startedAt    DateTime?
  endedAt      DateTime?

  @@index([status, createdAt])   // queue query
  @@index([nodeId, status])      // crash cleanup
}

model PendingSession {
  id           String   @id @default(uuid())
  capabilities Json
  priority     Int      @default(0)
  createdAt    DateTime @default(now())
  timeoutAt    DateTime // hard deadline — auto-fail after this

  @@index([createdAt, priority])
}
```

### Node Local Schema (SQLite — logs only)

```prisma
model CommandLog {
  id        String   @id @default(uuid())
  sessionId String
  command   String
  args      Json?
  response  Json?
  duration  Int      // ms
  healed    Boolean  @default(false)
  healTier  Int?     // 1-5
  createdAt DateTime @default(now())

  @@index([sessionId, createdAt])
}
```

**Key improvements over current plugin:**

- Explicit indexes — no full table scans during allocation
- `PendingSession.timeoutAt` — no indefinitely hanging queue entries
- `Session.failReason` — structured failure context
- Hub DB never stores command logs — no write contention from high-frequency logging

---

## Authentication & Security

### Hub-Node (pre-shared token)

```bash
# Hub
XENON_NODE_TOKEN=your-secret-token

# Node (must match)
XENON_HUB_URL=ws://hub-host:4723
XENON_NODE_TOKEN=your-secret-token
```

```typescript
// Hub Socket.io auth middleware
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token || !validateToken(token)) {
    return next(new Error('UNAUTHORIZED'));
  }
  next();
});
```

Token hashed (bcrypt) before DB storage. Never logged. Rejected connections get no detail beyond `UNAUTHORIZED`.

### REST API (test clients → Hub)

```
Single-machine → no auth required
Multi-node     → X-Xenon-API-Key header (XENON_API_KEY env var)
```

### Security Fixes Over Current Plugin

| Issue                            | Fix                                        |
| -------------------------------- | ------------------------------------------ |
| `cors: origin: '*'` on Socket.io | Configurable `XENON_ALLOWED_ORIGINS`       |
| `tlsRejectUnauthorized` boolean  | Proper TLS cert + CA bundle validation     |
| No Node identity validation      | Token on handshake, hashed in DB           |
| Secrets visible in logs          | Redaction enforced in `@xenon/core` logger |

---

## Observability (OpenTelemetry)

All three signals exported via OTLP. No vendor lock-in — works with Jaeger, Grafana Tempo, Datadog, New Relic, Honeycomb.

### Metrics

```
@xenon/hub
  session.allocation.duration_ms   histogram   (request → device locked)
  session.queue.depth              gauge       (pending sessions)
  session.queue.wait_time_ms       histogram   (time in queue)
  node.count                       gauge       (online/offline)
  device.count                     gauge       (free/busy/offline per platform)
  session.total                    counter     (passed/failed/timed_out)

@xenon/node
  command.duration_ms              histogram   (per WebDriver command)
  healing.attempts                 counter     (per tier: 1-5)
  healing.success_rate             gauge       (per tier)
  ffmpeg.active_processes          gauge       (concurrent recordings)
  device.discovery.duration_ms     histogram   (per discovery cycle)
```

### Distributed Traces

Trace context flows end-to-end:

```
Test client → Hub POST /session (new root trace)
  → DeviceAllocator span
  → HubEvents.ALLOCATE (traceId injected into event payload)
    → Node LocalSessionManager span
      → command execution span
        → HealingOrchestrator span (if healing triggered)
```

### Configuration

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://collector:4318
OTEL_SERVICE_NAME=xenon-hub    # or xenon-node
OTEL_TRACES_EXPORTER=otlp
OTEL_METRICS_EXPORTER=otlp
OTEL_LOGS_EXPORTER=otlp
```

---

## Deployment

### Single-Machine (`docker-compose.yml`)

```yaml
services:
  xenon:
    image: xenon/hub:latest
    environment:
      XENON_MODE: standalone # Hub + Node in same process
      XENON_DB: sqlite
      XENON_PORT: 4723
    volumes:
      - ./xenon-data:/data # SQLite + recordings
    ports:
      - '4723:4723'
```

### Multi-Node (`docker-compose.multi.yml`)

```yaml
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_DB: xenon
      POSTGRES_PASSWORD: ${DB_PASSWORD}

  hub:
    image: xenon/hub:latest
    environment:
      XENON_DB: postgresql
      DATABASE_URL: postgresql://postgres:${DB_PASSWORD}@postgres/xenon
      XENON_NODE_TOKEN: ${NODE_TOKEN}
      XENON_API_KEY: ${API_KEY}
      XENON_PORT: 4723
    depends_on: [postgres]
    ports:
      - '4723:4723'

  node-1:
    image: xenon/node:latest
    environment:
      XENON_HUB_URL: ws://hub:4723
      XENON_NODE_TOKEN: ${NODE_TOKEN}
      XENON_APPIUM_PORT: 4724
    volumes:
      - /dev/bus/usb:/dev/bus/usb # Android USB devices
    privileged: true
```

Remote Nodes on separate machines run the `xenon/node` image alone — set `XENON_HUB_URL`, done.

### Upgrade Path (Single → Multi-Node)

```
1. Stop standalone container
2. Export data (migration script provided)
3. Start docker-compose.multi.yml
4. Point additional Node machines at Hub URL
```

No code change required — same images, different compose file.

---

## Testing Strategy

### Three-Layer Pyramid

```
@xenon/core (unit)
  ├── HealingOrchestrator — mock each tier, verify fallback chain
  ├── DeviceManagers — mock adb/simctl, verify discovery + cleanup
  ├── WebSocket event contracts — validate payload shapes
  └── Target: 80%+ coverage (NYC)

@xenon/hub (unit + integration)
  Unit:
  ├── DeviceAllocator — concurrent requests, lock correctness
  ├── NodeRegistry — heartbeat expiry, dead detection timing
  ├── SessionRouter — queue persistence, timeout enforcement
  └── DB queries — against real PostgreSQL (no mocks)
  Integration:
  ├── Full startup → Node register → device allocation flow
  ├── Node crash simulation → session fail → device release
  └── Queue: 50 pending → devices free one by one → FIFO order

@xenon/node (unit + E2E)
  Unit:
  ├── HubClient — reconnect backoff, event queue flush on reconnect
  ├── LocalSessionManager — session lifecycle, command interception
  └── StreamManager — FFmpeg process cleanup
  E2E (tagged @e2e, real devices required):
  ├── Full flow: test client → Hub → Node → real device
  ├── Healing: break selector → verify tier escalation → success
  └── Node crash: kill Node process → Hub detects in <20s
```

### CI Strategy

```
PR checks    → unit tests only (fast, no devices)
Nightly      → integration + E2E (device lab required)
Pre-release  → full suite including docker-compose multi-node
```

**Key fix:** Hub integration tests run against real PostgreSQL container — no mocked DB. SQLite concurrency bugs caught at test time, not production.

---

## Deferred (Future Milestones)

- **Multi-Hub active-active HA** — requires PostgreSQL advisory locks or Redis
- **Transparent session reassignment** — requires session state serialization
- **MySQL/other DB support** — YAGNI until there is a concrete requirement
- **Appium-agnostic routing** — Selenium Grid, cloud providers (BrowserStack, Sauce)
