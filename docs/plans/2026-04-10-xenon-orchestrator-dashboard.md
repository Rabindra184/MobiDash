# Xenon Orchestrator — Plan 6: Dashboard Data API

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Prerequisite:** Plans 1-2 must be complete. `@xenon/core` and `@xenon/hub` must build successfully. Prisma schema with `Session`, `Build`, `SessionLog`, `Log`, `Profiling`, `WebConfig`, and `App` models must exist.

**Goal:** Build the Dashboard Data API layer inside `@xenon/hub` — REST endpoints for sessions, builds, config, and metrics; a Socket.io `DashboardBroadcaster` for real-time UI updates; an AI-powered `FailureAnalysisService` for post-mortem root-cause analysis; and a `DashboardEventHandler` that bridges Node-forwarded events to both database persistence and dashboard broadcasts.

**Architecture:** All dashboard features live in `@xenon/hub` since the React frontend at `/xenon/` connects exclusively to Hub. REST endpoints use Express routers mounted under `/xenon/api/dashboard/`. The `DashboardBroadcaster` wraps Socket.io's `/dashboard` room and exposes typed `emit*` methods. The `FailureAnalysisService` runs asynchronously after session failure — it first categorizes via regex pattern matching, then optionally calls an LLM (Anthropic/OpenAI/Gemini/Ollama) for deep root-cause analysis. The `DashboardEventHandler` listens to internal Hub events (session lifecycle, device changes, node heartbeats) and fans out to both the broadcaster and Prisma persistence.

**Tech Stack:** TypeScript 5.5, Express 4, Socket.io 4, Prisma 5 (PostgreSQL/SQLite), Mocha + Chai + Sinon, `@anthropic-ai/sdk`, `openai`, `@google/generative-ai`

---

## File Map

```
packages/hub/
├── src/
│   ├── dashboard/
│   │   ├── DashboardBroadcaster.ts         ← Socket.io /dashboard room emitter
│   │   ├── DashboardEventHandler.ts        ← bridges internal events to broadcasts + DB
│   │   ├── FailureAnalysisService.ts       ← regex categorization + AI root-cause
│   │   ├── DashboardCommands.ts            ← xenon: command interception (setSessionName, etc.)
│   │   └── services/
│   │       ├── session-service.ts          ← getOrCreateBuild, updateSession, cleanupZombies
│   │       ├── config-service.ts           ← WebConfig CRUD (healthCheck, buildCleanup, etc.)
│   │       └── metrics-service.ts          ← Prometheus-style counters + getMetrics()
│   ├── routers/
│   │   └── dashboard.router.ts             ← mounts all /xenon/api/dashboard/* endpoints
│   └── services/
│       └── AIService.ts                    ← multi-provider LLM abstraction (Gemini/OpenAI/Anthropic/Ollama)
└── test/
    └── dashboard/
        ├── dashboard.router.spec.ts
        ├── DashboardBroadcaster.spec.ts
        ├── DashboardEventHandler.spec.ts
        ├── FailureAnalysisService.spec.ts
        ├── DashboardCommands.spec.ts
        └── services/
            ├── session-service.spec.ts
            ├── config-service.spec.ts
            └── metrics-service.spec.ts
```

---

## Task 1: Dashboard session service

**Files:**
- Create: `packages/hub/src/dashboard/services/session-service.ts`
- Create: `packages/hub/test/dashboard/services/session-service.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/hub/test/dashboard/services/session-service.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import {
  getOrCreateNewBuild,
  getSessionById,
  updateSessionDetails,
  cleanupZombieSessions,
} from '../../../src/dashboard/services/session-service';

// Mock prisma — tests inject a fake prisma client
describe('SessionService', () => {
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      build: {
        findFirst: sinon.stub(),
        create: sinon.stub(),
        update: sinon.stub(),
      },
      session: {
        findFirst: sinon.stub(),
        findUnique: sinon.stub(),
        findMany: sinon.stub(),
        update: sinon.stub(),
        updateMany: sinon.stub(),
        count: sinon.stub().resolves(0),
      },
    };
  });

  describe('getOrCreateNewBuild', () => {
    it('should create a new build if none exists', async () => {
      mockPrisma.build.findFirst.resolves(null);
      mockPrisma.build.create.resolves({ id: 'b1', name: 'My Build' });

      const build = await getOrCreateNewBuild('My Build', mockPrisma);
      expect(build.name).to.equal('My Build');
      expect(mockPrisma.build.create.calledOnce).to.be.true;
    });

    it('should reuse a build if updated within 30 minutes', async () => {
      const recentBuild = {
        id: 'b1',
        name: 'My Build',
        updatedAt: new Date(), // just now
      };
      mockPrisma.build.findFirst.resolves(recentBuild);
      mockPrisma.build.update.resolves(recentBuild);

      const build = await getOrCreateNewBuild('My Build', mockPrisma);
      expect(build.id).to.equal('b1');
      expect(mockPrisma.build.update.calledOnce).to.be.true;
      expect(mockPrisma.build.create.called).to.be.false;
    });

    it('should create a new build if existing one is stale (>30 min)', async () => {
      const staleBuild = {
        id: 'b1',
        name: 'My Build',
        updatedAt: new Date(Date.now() - 60 * 60 * 1000), // 1 hour ago
      };
      mockPrisma.build.findFirst.resolves(staleBuild);
      mockPrisma.build.create.resolves({ id: 'b2', name: 'My Build' });

      const build = await getOrCreateNewBuild('My Build', mockPrisma);
      expect(build.id).to.equal('b2');
      expect(mockPrisma.build.create.calledOnce).to.be.true;
    });
  });

  describe('cleanupZombieSessions', () => {
    it('should mark all running sessions as failed on startup', async () => {
      mockPrisma.session.findMany.resolves([{ id: 's1', status: 'running' }]);
      mockPrisma.session.updateMany.resolves({ count: 1 });
      mockPrisma.session.count.resolves(0);

      await cleanupZombieSessions([], mockPrisma);
      expect(mockPrisma.session.updateMany.calledOnce).to.be.true;
      const updateCall = mockPrisma.session.updateMany.firstCall.args[0];
      expect(updateCall.data.status).to.equal('failed');
    });

    it('should skip sessions in ignoreSessionIds', async () => {
      mockPrisma.session.findMany.resolves([]);
      mockPrisma.session.updateMany.resolves({ count: 0 });
      mockPrisma.session.count.resolves(0);

      await cleanupZombieSessions(['s1'], mockPrisma);
      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.id.notIn).to.deep.equal(['s1']);
    });
  });
});
```

- [ ] **Step 2: Implement the service**

```typescript
// packages/hub/src/dashboard/services/session-service.ts
import { PrismaClient } from '@prisma/client';
import { Logger } from '@xenon/core';

const log = Logger.create('SessionService');

const BUILD_WARM_WINDOW_MINUTES = 30;

/**
 * Find a recent build with the same name, or create a new one.
 * Builds are "warm" for 30 minutes — sessions arriving within this window
 * attach to the same build record.
 */
export async function getOrCreateNewBuild(
  buildName: string,
  prisma: PrismaClient,
) {
  const build = await prisma.build.findFirst({
    where: { name: buildName },
    orderBy: { updatedAt: 'desc' },
  });

  if (build) {
    const lastUpdate = new Date(build.updatedAt).getTime();
    const diffInMinutes = (Date.now() - lastUpdate) / (1000 * 60);

    if (diffInMinutes < BUILD_WARM_WINDOW_MINUTES) {
      // Touch the build to extend the warm window
      return await prisma.build.update({
        where: { id: build.id },
        data: { updatedAt: new Date() },
      });
    }
  }

  return await prisma.build.create({
    data: { name: buildName },
  });
}

export async function getSessionById(sessionId: string, prisma: PrismaClient) {
  return await prisma.session.findFirst({
    where: { id: sessionId },
  });
}

export async function updateSessionDetails(
  sessionId: string,
  data: Record<string, any>,
  prisma: PrismaClient,
) {
  return await prisma.session.update({
    where: { id: sessionId },
    data,
  });
}

/**
 * Marks all orphaned "running" sessions as FAILED on startup.
 * Also repairs sessions missing a build_id by assigning them to "Default Build".
 */
export async function cleanupZombieSessions(
  ignoreSessionIds: string[] = [],
  prisma: PrismaClient,
) {
  const whereClause: any = { status: 'running' };

  if (ignoreSessionIds.length > 0) {
    whereClause.id = { notIn: ignoreSessionIds };
  }

  const orphanedSessions = await prisma.session.findMany({ where: whereClause });

  if (orphanedSessions.length > 0) {
    log.info(`Cleaning up ${orphanedSessions.length} zombie sessions...`);
    await prisma.session.updateMany({
      where: whereClause,
      data: {
        status: 'failed',
        failure_reason: 'Session interrupted (Server restart or process crash)',
        endTime: new Date(),
      },
    });
  }

  // Repair sessions with no build_id
  const missingBuildCount = await prisma.session.count({
    where: { build_id: null },
  });

  if (missingBuildCount > 0) {
    log.info(`Repairing ${missingBuildCount} orphaned sessions...`);
    const defaultBuild = await getOrCreateNewBuild('Default Build', prisma);
    await prisma.session.updateMany({
      where: { build_id: null },
      data: { build_id: defaultBuild.id },
    });
  }
}
```

- [ ] **Step 3: Verify** — `cd packages/hub && pnpm test -- --grep "SessionService"`
- [ ] **Step 4: Commit** — `git commit -m "feat(hub): add session service for build management and zombie cleanup"`

---

## Task 2: Dashboard config and metrics services

**Files:**
- Create: `packages/hub/src/dashboard/services/config-service.ts`
- Create: `packages/hub/src/dashboard/services/metrics-service.ts`
- Create: `packages/hub/test/dashboard/services/config-service.spec.ts`
- Create: `packages/hub/test/dashboard/services/metrics-service.spec.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// packages/hub/test/dashboard/services/config-service.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { WebConfigService, IWebConfig } from '../../../src/dashboard/services/config-service';

describe('WebConfigService', () => {
  let service: WebConfigService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      webConfig: {
        findMany: sinon.stub(),
        upsert: sinon.stub(),
      },
    };
    service = new WebConfigService(mockPrisma);
  });

  it('should return empty config when no records exist', async () => {
    mockPrisma.webConfig.findMany.resolves([]);
    const config = await service.getConfig();
    expect(config).to.deep.equal({});
  });

  it('should parse healthCheckIntervalMs as integer', async () => {
    mockPrisma.webConfig.findMany.resolves([
      { id: 'global', name: 'healthCheckIntervalMs', value: '5000' },
    ]);
    const config = await service.getConfig();
    expect(config.healthCheckIntervalMs).to.equal(5000);
  });

  it('should upsert config values on setConfig', async () => {
    mockPrisma.webConfig.upsert.resolves({});
    await service.setConfig({ healthCheckIntervalMs: 10000 });
    expect(mockPrisma.webConfig.upsert.calledOnce).to.be.true;
    const args = mockPrisma.webConfig.upsert.firstCall.args[0];
    expect(args.update.value).to.equal('10000');
  });
});
```

```typescript
// packages/hub/test/dashboard/services/metrics-service.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { MetricsService } from '../../../src/dashboard/services/metrics-service';

describe('MetricsService', () => {
  let service: MetricsService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      webConfig: {
        findUnique: sinon.stub(),
        upsert: sinon.stub(),
      },
    };
    service = new MetricsService(mockPrisma);
  });

  it('should increment session start counter', async () => {
    mockPrisma.webConfig.findUnique.resolves(null);
    mockPrisma.webConfig.upsert.resolves({});

    await service.incrementSessionStart();

    expect(mockPrisma.webConfig.upsert.calledOnce).to.be.true;
    const args = mockPrisma.webConfig.upsert.firstCall.args[0];
    expect(args.where.name).to.equal('metric_session_starts');
    expect(args.create.value).to.equal('1');
  });

  it('should increment existing counter value', async () => {
    mockPrisma.webConfig.findUnique.resolves({ name: 'metric_session_starts', value: '5' });
    mockPrisma.webConfig.upsert.resolves({});

    await service.incrementSessionStart();

    const args = mockPrisma.webConfig.upsert.firstCall.args[0];
    expect(args.update.value).to.equal('6');
  });

  it('should produce Prometheus-compatible metrics output', async () => {
    mockPrisma.webConfig.findUnique.callsFake(async (q: any) => {
      const map: Record<string, string> = {
        metric_session_starts: '10',
        metric_session_successes: '8',
        metric_session_failures: '2',
        metric_healing_attempts: '3',
        metric_healing_successes: '2',
      };
      return map[q.where.name] ? { value: map[q.where.name] } : null;
    });

    const output = await service.getMetrics({ activeSessions: 1, totalDevices: 5, busyDevices: 2, offlineDevices: 0 });
    expect(output).to.include('xenon_sessions_total{status="started"} 10');
    expect(output).to.include('xenon_sessions_total{status="success"} 8');
    expect(output).to.include('xenon_devices_total 5');
    expect(output).to.include('xenon_healing_total{status="attempt"} 3');
  });
});
```

- [ ] **Step 2: Implement config-service**

```typescript
// packages/hub/src/dashboard/services/config-service.ts
import { PrismaClient } from '@prisma/client';

export interface IWebConfig {
  healthCheckIntervalMs?: number;
  healthCheckSchedule?: string;
  buildCleanupDays?: number;
  buildCleanupMaxCount?: number;
  buildCleanupSchedule?: string;
  deleteBuildAssets?: boolean;
}

const CONFIG_ID = 'global';

const PARSERS: Record<string, (v: string) => any> = {
  healthCheckIntervalMs: (v) => parseInt(v, 10),
  healthCheckSchedule:   (v) => v,
  buildCleanupDays:      (v) => parseInt(v, 10),
  buildCleanupMaxCount:  (v) => parseInt(v, 10),
  buildCleanupSchedule:  (v) => v,
  deleteBuildAssets:      (v) => v === 'true',
};

export class WebConfigService {
  constructor(private prisma: PrismaClient) {}

  async getConfig(): Promise<IWebConfig> {
    const configs = await this.prisma.webConfig.findMany({
      where: { id: CONFIG_ID },
    });

    const result: IWebConfig = {};
    for (const config of configs) {
      const parser = PARSERS[config.name];
      if (parser) {
        (result as any)[config.name] = parser(config.value);
      }
    }
    return result;
  }

  async setConfig(config: IWebConfig): Promise<void> {
    const promises: Promise<any>[] = [];

    for (const [key, value] of Object.entries(config)) {
      if (value !== undefined && key in PARSERS) {
        promises.push(
          this.prisma.webConfig.upsert({
            where: { name: key },
            update: { value: String(value) },
            create: { id: CONFIG_ID, name: key, value: String(value) },
          }),
        );
      }
    }

    await Promise.all(promises);
  }
}
```

- [ ] **Step 3: Implement metrics-service**

```typescript
// packages/hub/src/dashboard/services/metrics-service.ts
import { PrismaClient } from '@prisma/client';
import { Logger } from '@xenon/core';

const log = Logger.create('MetricsService');

export interface MetricsContext {
  activeSessions: number;
  totalDevices: number;
  busyDevices: number;
  offlineDevices: number;
}

export class MetricsService {
  constructor(private prisma: PrismaClient) {}

  private async incrementMetric(name: string): Promise<void> {
    try {
      const existing = await this.prisma.webConfig.findUnique({
        where: { name },
      });
      const currentValue = existing ? parseInt(existing.value, 10) : 0;
      await this.prisma.webConfig.upsert({
        where: { name },
        update: { value: String(currentValue + 1) },
        create: { id: name, name, value: '1' },
      });
    } catch (error: any) {
      log.error(`Failed to increment ${name}: ${error.message}`);
    }
  }

  private async getMetric(name: string): Promise<number> {
    try {
      const config = await this.prisma.webConfig.findUnique({ where: { name } });
      return config ? parseInt(config.value, 10) : 0;
    } catch {
      return 0;
    }
  }

  async incrementSessionStart(): Promise<void> {
    await this.incrementMetric('metric_session_starts');
  }

  async incrementSessionSuccess(): Promise<void> {
    await this.incrementMetric('metric_session_successes');
  }

  async incrementSessionFailure(): Promise<void> {
    await this.incrementMetric('metric_session_failures');
  }

  async incrementHealingAttempt(): Promise<void> {
    await this.incrementMetric('metric_healing_attempts');
  }

  async incrementHealingSuccess(): Promise<void> {
    await this.incrementMetric('metric_healing_successes');
  }

  async resetAllMetrics(): Promise<void> {
    const metricNames = [
      'metric_session_starts',
      'metric_session_successes',
      'metric_session_failures',
      'metric_healing_attempts',
      'metric_healing_successes',
    ];
    for (const name of metricNames) {
      await this.prisma.webConfig.upsert({
        where: { name },
        update: { value: '0' },
        create: { id: name, name, value: '0' },
      });
    }
  }

  /**
   * Produces Prometheus-compatible text output for /metrics scraping.
   */
  async getMetrics(ctx: MetricsContext): Promise<string> {
    const [starts, successes, failures, healAttempts, healSuccesses] =
      await Promise.all([
        this.getMetric('metric_session_starts'),
        this.getMetric('metric_session_successes'),
        this.getMetric('metric_session_failures'),
        this.getMetric('metric_healing_attempts'),
        this.getMetric('metric_healing_successes'),
      ]);

    const lines = [
      '# HELP xenon_sessions_total Total number of sessions across all time',
      '# TYPE xenon_sessions_total counter',
      `xenon_sessions_total{status="started"} ${starts}`,
      `xenon_sessions_total{status="success"} ${successes}`,
      `xenon_sessions_total{status="failure"} ${failures}`,
      '',
      '# HELP xenon_sessions_active Current active sessions in the hub',
      '# TYPE xenon_sessions_active gauge',
      `xenon_sessions_active ${ctx.activeSessions}`,
      '',
      '# HELP xenon_devices_total Total managed devices in the fleet',
      '# TYPE xenon_devices_total gauge',
      `xenon_devices_total ${ctx.totalDevices}`,
      '',
      '# HELP xenon_devices_busy Current devices in active use',
      '# TYPE xenon_devices_busy gauge',
      `xenon_devices_busy ${ctx.busyDevices}`,
      '',
      '# HELP xenon_devices_offline Devices currently not reachable',
      '# TYPE xenon_devices_offline gauge',
      `xenon_devices_offline ${ctx.offlineDevices}`,
      '',
      '# HELP xenon_healing_total AI self-healing operations',
      '# TYPE xenon_healing_total counter',
      `xenon_healing_total{status="attempt"} ${healAttempts}`,
      `xenon_healing_total{status="success"} ${healSuccesses}`,
    ];

    return lines.join('\n') + '\n';
  }
}
```

- [ ] **Step 4: Verify** — `cd packages/hub && pnpm test -- --grep "WebConfigService|MetricsService"`
- [ ] **Step 5: Commit** — `git commit -m "feat(hub): add config and metrics services for dashboard"`

---

## Task 3: Dashboard REST router

**Files:**
- Create: `packages/hub/src/routers/dashboard.router.ts`
- Create: `packages/hub/test/dashboard/dashboard.router.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/hub/test/dashboard/dashboard.router.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import express from 'express';
import request from 'supertest';

// We test the router via supertest against a minimal Express app.
// Dependencies (prisma, services) are stubbed.
describe('Dashboard Router', () => {
  let app: express.Application;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        findFirst: sinon.stub(),
        findMany: sinon.stub().resolves([]),
      },
      build: {
        findMany: sinon.stub().resolves([]),
      },
      sessionLog: {
        findMany: sinon.stub().resolves([]),
      },
      log: {
        findMany: sinon.stub().resolves([]),
      },
      profiling: {
        findMany: sinon.stub().resolves([]),
      },
    };
  });

  describe('GET /xenon/api/dashboard/session', () => {
    it('should return sessions with default ordering', async () => {
      const fakeSessions = [
        { id: 's1', status: 'running', device_platform: 'android' },
        { id: 's2', status: 'success', device_platform: 'ios' },
      ];
      mockPrisma.session.findMany.resolves(fakeSessions);

      // Build app with router
      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(app).get('/xenon/api/dashboard/session');
      expect(res.status).to.equal(200);
      expect(res.body).to.have.length(2);
      expect(res.body[0].id).to.equal('s1');
    });

    it('should filter sessions by status query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(app).get('/xenon/api/dashboard/session?status=failed');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.status).to.equal('failed');
    });

    it('should filter sessions by platform query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(app).get('/xenon/api/dashboard/session?platform=ios');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.device_platform).to.equal('ios');
    });

    it('should filter sessions by buildId query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(app).get('/xenon/api/dashboard/session?buildId=b1');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.build_id).to.equal('b1');
    });

    it('should support free-text search via query param', async () => {
      mockPrisma.session.findMany.resolves([]);

      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      await request(app).get('/xenon/api/dashboard/session?query=login');

      const where = mockPrisma.session.findMany.firstCall.args[0].where;
      expect(where.OR).to.be.an('array');
      expect(where.OR.length).to.be.greaterThan(0);
    });
  });

  describe('GET /xenon/api/dashboard/build', () => {
    it('should return builds with session counts', async () => {
      mockPrisma.build.findMany.resolves([
        {
          id: 'b1',
          name: 'Build 1',
          _count: { sessions: 3 },
          sessions: [
            { status: 'success' },
            { status: 'failed' },
            { status: 'running' },
          ],
        },
      ]);

      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(app).get('/xenon/api/dashboard/build');
      expect(res.status).to.equal(200);
      expect(res.body[0].sessionCount).to.equal(3);
      expect(res.body[0].passedCount).to.equal(1);
      expect(res.body[0].failedCount).to.equal(1);
      expect(res.body[0].runningCount).to.equal(1);
      expect(res.body[0].sessions).to.be.undefined; // raw sessions removed
    });
  });

  describe('Session-scoped endpoints', () => {
    it('should return 404 for invalid session ID', async () => {
      mockPrisma.session.findFirst.resolves(null);

      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(app).get('/xenon/api/dashboard/session/invalid-id/session_log');
      expect(res.status).to.equal(404);
      expect(res.body.error).to.be.true;
    });

    it('should allow manual_ prefixed sessions without DB lookup', async () => {
      mockPrisma.sessionLog.findMany.resolves([]);

      const { createDashboardRouter } = await import('../../src/routers/dashboard.router');
      app = express();
      app.use('/xenon/api/dashboard', createDashboardRouter(mockPrisma));

      const res = await request(app).get('/xenon/api/dashboard/session/manual_abc/session_log');
      expect(res.status).to.equal(200);
    });
  });
});
```

- [ ] **Step 2: Implement the router**

```typescript
// packages/hub/src/routers/dashboard.router.ts
import { Router, Request, Response, NextFunction } from 'express';
import { PrismaClient } from '@prisma/client';
import { WebConfigService } from '../dashboard/services/config-service';
import { MetricsService } from '../dashboard/services/metrics-service';

export function createDashboardRouter(
  prisma: PrismaClient,
  deps?: {
    configService?: WebConfigService;
    metricsService?: MetricsService;
    getHubConfig?: () => any;
    getDeviceStats?: () => Promise<{ total: number; busy: number; offline: number }>;
    getActiveSessionCount?: () => number;
  },
): Router {
  const router = Router();
  const configService = deps?.configService ?? new WebConfigService(prisma);
  const metricsService = deps?.metricsService ?? new MetricsService(prisma);

  // --- Session Guard Middleware ---
  async function isValidSession(req: Request, res: Response, next: NextFunction) {
    const sessionId = req.params.sessionId;

    // Allow virtual manual sessions without DB lookup
    if (sessionId?.startsWith('manual_')) {
      return next();
    }

    const session = await prisma.session.findFirst({ where: { id: sessionId } });
    if (!session) {
      return res.status(404).json({
        error: true,
        message: `Session with id ${sessionId} not found`,
      });
    }
    return next();
  }

  // --- Sessions ---
  router.get('/session', async (req: Request, res: Response) => {
    const { buildId, query, status, platform } = req.query;
    const where: any = {};

    if (buildId) where.build_id = buildId as string;
    if (status)  where.status = status as string;
    if (platform) where.device_platform = platform as string;

    if (query) {
      where.OR = [
        { id: { contains: query as string } },
        { name: { contains: query as string } },
        { device_udid: { contains: query as string } },
        { device_name: { contains: query as string } },
        { failure_category: { contains: query as string } },
        { tags: { contains: query as string } },
      ];
    }

    const sessions = await prisma.session.findMany({
      orderBy: { createdAt: 'desc' },
      where,
      take: 500,
    });
    return res.status(200).json(sessions);
  });

  // --- Builds ---
  router.get('/build', async (_req: Request, res: Response) => {
    const builds = await prisma.build.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { sessions: true } },
        sessions: { select: { status: true } },
      },
    });

    const formattedBuilds = builds.map((b: any) => ({
      ...b,
      sessionCount: b._count.sessions,
      passedCount: b.sessions.filter((s: any) =>
        ['success', 'passed'].includes(s.status),
      ).length,
      failedCount: b.sessions.filter((s: any) => s.status === 'failed').length,
      runningCount: b.sessions.filter((s: any) => s.status === 'running').length,
      sessions: undefined,
    }));

    return res.status(200).json(formattedBuilds);
  });

  // --- Session-scoped routes (guard applied) ---
  router.use('/session/:sessionId', isValidSession);

  router.get('/session/:sessionId/session_log', async (req: Request, res: Response) => {
    const logs = await prisma.sessionLog.findMany({
      orderBy: { createdAt: 'desc' },
      where: { session_id: req.params.sessionId },
    });
    return res.status(200).json(logs);
  });

  router.get('/session/:sessionId/logs/device', async (req: Request, res: Response) => {
    const logs = await prisma.log.findMany({
      orderBy: { createdAt: 'asc' },
      where: { session_id: req.params.sessionId, log_type: 'DEVICE' },
    });
    return res.status(200).json(logs);
  });

  router.get('/session/:sessionId/logs/debug', async (req: Request, res: Response) => {
    const logs = await prisma.log.findMany({
      orderBy: { createdAt: 'asc' },
      where: { session_id: req.params.sessionId, log_type: 'DEBUG' },
    });
    return res.status(200).json(logs);
  });

  router.get('/session/:sessionId/profiling', async (req: Request, res: Response) => {
    const data = await prisma.profiling.findMany({
      orderBy: { timestamp: 'asc' },
      where: { session_id: req.params.sessionId },
    });
    return res.status(200).json(data);
  });

  // --- Config ---
  router.get('/config', async (_req: Request, res: Response) => {
    try {
      const dbConfig = await configService.getConfig();
      const hubConfig = deps?.getHubConfig?.() ?? {};

      // Sanitize AI keys — return boolean existence only
      const aiConfig = {
        aiProvider: hubConfig.aiProvider,
        aiModel: hubConfig.aiModel,
        aiBaseUrl: hubConfig.aiBaseUrl,
        geminiModel: hubConfig.geminiModel,
        openaiModel: hubConfig.openaiModel,
        anthropicModel: hubConfig.anthropicModel,
        ollamaModel: hubConfig.ollamaModel,
        geminiSet: !!hubConfig.geminiApiKey,
        openaiSet: !!hubConfig.openaiApiKey,
        anthropicSet: !!hubConfig.anthropicApiKey,
      };

      return res.status(200).json({ ...dbConfig, ...aiConfig });
    } catch (err: any) {
      return res.status(500).json({ error: true, message: err.message });
    }
  });

  router.post('/config', async (req: Request, res: Response) => {
    try {
      await configService.setConfig(req.body);
      return res.status(200).json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ error: true, message: err.message });
    }
  });

  // --- Metrics ---
  router.post('/config/reset-metrics', async (_req: Request, res: Response) => {
    try {
      await metricsService.resetAllMetrics();
      return res.status(200).json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ error: true, message: err.message });
    }
  });

  router.get('/metrics', async (_req: Request, res: Response) => {
    try {
      const deviceStats = deps?.getDeviceStats
        ? await deps.getDeviceStats()
        : { total: 0, busy: 0, offline: 0 };
      const activeSessions = deps?.getActiveSessionCount?.() ?? 0;

      const metricsText = await metricsService.getMetrics({
        activeSessions,
        totalDevices: deviceStats.total,
        busyDevices: deviceStats.busy,
        offlineDevices: deviceStats.offline,
      });

      res.set('Content-Type', 'text/plain; version=0.0.4');
      return res.status(200).send(metricsText);
    } catch (err: any) {
      return res.status(500).json({ error: true, message: err.message });
    }
  });

  return router;
}
```

- [ ] **Step 3: Verify** — `cd packages/hub && pnpm test -- --grep "Dashboard Router"`
- [ ] **Step 4: Commit** — `git commit -m "feat(hub): add dashboard REST router for sessions, builds, config, metrics"`

---

## Task 4: DashboardBroadcaster

**Files:**
- Create: `packages/hub/src/dashboard/DashboardBroadcaster.ts`
- Create: `packages/hub/test/dashboard/DashboardBroadcaster.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/hub/test/dashboard/DashboardBroadcaster.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { DashboardBroadcaster, DashboardEvents } from '../../src/dashboard/DashboardBroadcaster';

describe('DashboardBroadcaster', () => {
  let broadcaster: DashboardBroadcaster;
  let mockIo: any;

  beforeEach(() => {
    mockIo = {
      to: sinon.stub().returnsThis(),
      emit: sinon.stub(),
    };
    broadcaster = new DashboardBroadcaster(mockIo);
  });

  it('should emit session_started to the dashboard room', () => {
    broadcaster.emitSessionStarted({ id: 's1', status: 'running' });
    expect(mockIo.to.calledWith('dashboard')).to.be.true;
    expect(mockIo.emit.calledWith(DashboardEvents.SESSION_STARTED)).to.be.true;
  });

  it('should emit session_stopped with status and failure_reason', () => {
    broadcaster.emitSessionStopped({ id: 's1', status: 'failed', failure_reason: 'crash' });
    expect(mockIo.emit.calledWith(DashboardEvents.SESSION_STOPPED)).to.be.true;
    const payload = mockIo.emit.firstCall.args[1];
    expect(payload.status).to.equal('failed');
    expect(payload.failure_reason).to.equal('crash');
  });

  it('should emit session_command with session_id', () => {
    broadcaster.emitSessionCommand({ session_id: 's1', command_name: 'click' });
    expect(mockIo.emit.calledWith(DashboardEvents.SESSION_COMMAND)).to.be.true;
  });

  it('should emit device_added', () => {
    broadcaster.emitDeviceAdded({ udid: 'd1', platform: 'android' });
    expect(mockIo.emit.calledWith(DashboardEvents.DEVICE_ADDED)).to.be.true;
  });

  it('should emit device_removed', () => {
    broadcaster.emitDeviceRemoved({ udid: 'd1' });
    expect(mockIo.emit.calledWith(DashboardEvents.DEVICE_REMOVED)).to.be.true;
  });

  it('should emit device_status_changed', () => {
    broadcaster.emitDeviceStatusChanged({ udid: 'd1', busy: true });
    expect(mockIo.emit.calledWith(DashboardEvents.DEVICE_STATUS_CHANGED)).to.be.true;
  });

  it('should emit node_connected and node_disconnected', () => {
    broadcaster.emitNodeConnected({ host: '10.0.0.1' });
    expect(mockIo.emit.calledWith(DashboardEvents.NODE_CONNECTED)).to.be.true;

    broadcaster.emitNodeDisconnected({ host: '10.0.0.1' });
    expect(mockIo.emit.calledWith(DashboardEvents.NODE_DISCONNECTED)).to.be.true;
  });

  it('should emit healing_attempt with tier info', () => {
    broadcaster.emitHealingAttempt({
      session_id: 's1',
      selector: '#btn',
      tier: 3,
    });
    expect(mockIo.emit.calledWith(DashboardEvents.HEALING_ATTEMPT)).to.be.true;
    const payload = mockIo.emit.firstCall.args[1];
    expect(payload.tier).to.equal(3);
  });

  it('should emit healing_success', () => {
    broadcaster.emitHealingSuccess({
      session_id: 's1',
      original_selector: '#btn',
      healed_selector: '//button[@id="btn"]',
      confidence: 0.92,
      tier: 3,
    });
    expect(mockIo.emit.calledWith(DashboardEvents.HEALING_SUCCESS)).to.be.true;
  });
});
```

- [ ] **Step 2: Implement the broadcaster**

```typescript
// packages/hub/src/dashboard/DashboardBroadcaster.ts
import { Server as SocketIOServer } from 'socket.io';

export enum DashboardEvents {
  SESSION_STARTED       = 'session_started',
  SESSION_STOPPED       = 'session_stopped',
  SESSION_COMMAND       = 'session_command',
  DEVICE_ADDED          = 'device_added',
  DEVICE_REMOVED        = 'device_removed',
  DEVICE_STATUS_CHANGED = 'device_status_changed',
  NODE_CONNECTED        = 'node_connected',
  NODE_DISCONNECTED     = 'node_disconnected',
  HEALING_ATTEMPT       = 'healing_attempt',
  HEALING_SUCCESS       = 'healing_success',
}

const DASHBOARD_ROOM = 'dashboard';

export class DashboardBroadcaster {
  constructor(private io: SocketIOServer) {}

  private emit(event: DashboardEvents, data: any): void {
    this.io.to(DASHBOARD_ROOM).emit(event, data);
  }

  // --- Session events ---

  emitSessionStarted(data: Record<string, any>): void {
    this.emit(DashboardEvents.SESSION_STARTED, data);
  }

  emitSessionStopped(data: {
    id: string;
    status: string;
    failure_reason?: string;
  }): void {
    this.emit(DashboardEvents.SESSION_STOPPED, data);
  }

  emitSessionCommand(data: Record<string, any>): void {
    this.emit(DashboardEvents.SESSION_COMMAND, data);
  }

  // --- Device events ---

  emitDeviceAdded(data: { udid: string; platform: string; [key: string]: any }): void {
    this.emit(DashboardEvents.DEVICE_ADDED, data);
  }

  emitDeviceRemoved(data: { udid: string; [key: string]: any }): void {
    this.emit(DashboardEvents.DEVICE_REMOVED, data);
  }

  emitDeviceStatusChanged(data: { udid: string; [key: string]: any }): void {
    this.emit(DashboardEvents.DEVICE_STATUS_CHANGED, data);
  }

  // --- Node events ---

  emitNodeConnected(data: { host: string; [key: string]: any }): void {
    this.emit(DashboardEvents.NODE_CONNECTED, data);
  }

  emitNodeDisconnected(data: { host: string; [key: string]: any }): void {
    this.emit(DashboardEvents.NODE_DISCONNECTED, data);
  }

  // --- Healing events ---

  emitHealingAttempt(data: {
    session_id: string;
    selector: string;
    tier: number;
    [key: string]: any;
  }): void {
    this.emit(DashboardEvents.HEALING_ATTEMPT, data);
  }

  emitHealingSuccess(data: {
    session_id: string;
    original_selector: string;
    healed_selector: string;
    confidence: number;
    tier: number;
    [key: string]: any;
  }): void {
    this.emit(DashboardEvents.HEALING_SUCCESS, data);
  }
}
```

- [ ] **Step 3: Verify** — `cd packages/hub && pnpm test -- --grep "DashboardBroadcaster"`
- [ ] **Step 4: Commit** — `git commit -m "feat(hub): add DashboardBroadcaster for Socket.io real-time events"`

---

## Task 5: FailureAnalysisService

**Files:**
- Create: `packages/hub/src/dashboard/FailureAnalysisService.ts`
- Create: `packages/hub/src/services/AIService.ts`
- Create: `packages/hub/test/dashboard/FailureAnalysisService.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/hub/test/dashboard/FailureAnalysisService.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import {
  FailureAnalysisService,
  ERROR_PATTERNS,
} from '../../src/dashboard/FailureAnalysisService';

describe('FailureAnalysisService', () => {
  let service: FailureAnalysisService;
  let mockPrisma: any;
  let mockAIService: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        findUnique: sinon.stub(),
        update: sinon.stub(),
      },
      sessionLog: {
        findMany: sinon.stub().resolves([]),
      },
      log: {
        findMany: sinon.stub().resolves([]),
      },
    };
    mockAIService = {
      isEnabled: sinon.stub().returns(false),
      analyzeFailure: sinon.stub().resolves('AI analysis result'),
    };
    service = new FailureAnalysisService(mockPrisma, mockAIService);
  });

  describe('Pattern matching', () => {
    it('should identify ELEMENT_NOT_FOUND from failure reason', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'NoSuchElementError: unable to find an element',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failure_category).to.equal('ELEMENT_NOT_FOUND');
    });

    it('should identify TIMEOUT from logs', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: '',
        SessionLog: [{ title: 'findElement', response: 'TimeoutException after 30s' }],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failure_category).to.equal('TIMEOUT');
    });

    it('should identify APP_CRASH', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'The application has crashed',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failure_category).to.equal('APP_CRASH');
    });

    it('should identify WDA_FAILURE', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'Unable to connect to WDA on real device',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failure_category).to.equal('WDA_FAILURE');
    });

    it('should fall back to UNKNOWN for unrecognized errors', async () => {
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'Something bizarre happened',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failure_category).to.equal('UNKNOWN');
    });
  });

  describe('AI analysis', () => {
    it('should call AI service when enabled', async () => {
      mockAIService.isEnabled.returns(true);
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'NoSuchElementError',
        SessionLog: [{ title: 'click', response: 'element not found', screenshot: null }],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      expect(mockAIService.analyzeFailure.calledOnce).to.be.true;
      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.ai_analysis).to.equal('AI analysis result');
    });

    it('should skip AI analysis when service is disabled', async () => {
      mockAIService.isEnabled.returns(false);
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'timeout',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      await service.analyzeSessionFailure('s1');

      expect(mockAIService.analyzeFailure.called).to.be.false;
      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.ai_analysis).to.be.null;
    });

    it('should gracefully handle AI service errors', async () => {
      mockAIService.isEnabled.returns(true);
      mockAIService.analyzeFailure.rejects(new Error('API rate limit'));
      mockPrisma.session.findUnique.resolves({
        id: 's1',
        failure_reason: 'timeout',
        SessionLog: [],
      });
      mockPrisma.session.update.resolves({});

      // Should not throw
      await service.analyzeSessionFailure('s1');

      const updateArgs = mockPrisma.session.update.firstCall.args[0];
      expect(updateArgs.data.failure_category).to.equal('TIMEOUT');
      expect(updateArgs.data.ai_analysis).to.be.null;
    });
  });

  it('should be a no-op for non-existent sessions', async () => {
    mockPrisma.session.findUnique.resolves(null);
    await service.analyzeSessionFailure('non-existent');
    expect(mockPrisma.session.update.called).to.be.false;
  });
});
```

- [ ] **Step 2: Implement the FailureAnalysisService**

```typescript
// packages/hub/src/dashboard/FailureAnalysisService.ts
import { PrismaClient } from '@prisma/client';
import { Logger } from '@xenon/core';

const log = Logger.create('FailureAnalysis');

export const ERROR_PATTERNS = [
  {
    category: 'ELEMENT_NOT_FOUND',
    patterns: [
      'NoSuchElementError',
      'unable to find an element',
      'An element could not be located',
      'no such element',
    ],
  },
  {
    category: 'APP_CRASH',
    patterns: [
      'Appium crashed',
      'process has died',
      'activity has died',
      'The application has crashed',
      'Application not responding',
      "is not running or cannot be found",
    ],
  },
  {
    category: 'TIMEOUT',
    patterns: [
      'timeout',
      'timed out',
      'TimeoutException',
      'New Command Timeout',
      'socket hang up',
    ],
  },
  {
    category: 'PERMISSION_BLOCKED',
    patterns: [
      'Permission alert',
      'Security alert',
      'Always Allow',
      'Allow while using app',
    ],
  },
  {
    category: 'WDA_FAILURE',
    patterns: [
      'WebDriverAgent',
      'WDA',
      'xcodebuild failed',
      'crashed with code',
      'Unable to connect to WDA',
      'Session does not exist',
      'the session is not in a running state',
    ],
  },
  {
    category: 'XENON_COMMAND_FAILURE',
    patterns: ['Command failed', 'telemetry failed', 'interceptor error'],
  },
  {
    category: 'SYSTEM_OVERLOAD',
    patterns: [
      'OutOfMemory',
      'MemoryLimit',
      'thermal throttling',
      'too many open files',
    ],
  },
];

export interface AIServiceInterface {
  isEnabled(): boolean;
  analyzeFailure(context: {
    sessionId: string;
    failureReason: string;
    commandLogs: any[];
    deviceLogs: string[];
    screenshotPath?: string;
  }): Promise<string | null>;
}

export class FailureAnalysisService {
  constructor(
    private prisma: PrismaClient,
    private aiService?: AIServiceInterface,
  ) {}

  /**
   * Analyzes a failed session:
   * 1. Regex pattern matching to categorize (ELEMENT_NOT_FOUND, TIMEOUT, etc.)
   * 2. Optionally calls LLM for deep root-cause analysis
   * 3. Persists failure_category and ai_analysis on the Session record
   */
  async analyzeSessionFailure(sessionId: string): Promise<void> {
    try {
      const session = await this.prisma.session.findUnique({
        where: { id: sessionId },
        include: {
          SessionLog: {
            where: { is_error: true },
            take: 5,
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      if (!session) return;

      // --- Step 1: Regex pattern matching ---
      const reason = session.failure_reason || '';
      const logsText = (session as any).SessionLog
        .map((l: any) => `${l.title} ${l.response}`)
        .join(' ');
      const combinedText = (reason + ' ' + logsText).toLowerCase();

      let identifiedCategory = 'UNKNOWN';
      for (const item of ERROR_PATTERNS) {
        if (item.patterns.some((p) => new RegExp(p, 'i').test(combinedText))) {
          identifiedCategory = item.category;
          break;
        }
      }

      log.info(`Session ${sessionId} categorized as ${identifiedCategory}`);

      // --- Step 2: AI root-cause analysis (optional) ---
      let aiAnalysis: string | null = null;

      if (this.aiService?.isEnabled()) {
        try {
          const lastDeviceLogs = await this.prisma.log.findMany({
            where: { session_id: sessionId, log_type: 'DEVICE' },
            take: 50,
            orderBy: { timestamp: 'desc' },
          });

          const lastCommands = await this.prisma.sessionLog.findMany({
            where: { session_id: sessionId },
            take: 10,
            orderBy: { createdAt: 'desc' },
          });

          const lastScreenshotLog = lastCommands.find(
            (l: any) => l.screenshot !== null,
          );

          aiAnalysis = await this.aiService.analyzeFailure({
            sessionId,
            failureReason: reason,
            commandLogs: lastCommands.map((c: any) => ({
              command: c.command_name,
              success: c.is_success,
              response: c.response?.slice(0, 500),
            })),
            deviceLogs: lastDeviceLogs.map((l: any) => l.message),
            screenshotPath: lastScreenshotLog?.screenshot || undefined,
          });
        } catch (aiErr: any) {
          log.warn(`AI analysis failed for ${sessionId}: ${aiErr.message}`);
        }
      }

      // --- Step 3: Persist results ---
      await this.prisma.session.update({
        where: { id: sessionId },
        data: {
          failure_category: identifiedCategory,
          ai_analysis: aiAnalysis,
        },
      });
    } catch (err: any) {
      log.error(`Failed to analyze session ${sessionId}: ${err.message}`);
    }
  }
}
```

- [ ] **Step 3: Implement the AIService (multi-provider LLM abstraction)**

```typescript
// packages/hub/src/services/AIService.ts
import { Logger } from '@xenon/core';

const log = Logger.create('AIService');

export interface AnalysisContext {
  sessionId: string;
  failureReason: string;
  commandLogs: any[];
  deviceLogs: string[];
  screenshotPath?: string;
}

interface LLMProvider {
  analyze(prompt: string, screenshotBase64?: string): Promise<string>;
}

export interface AIServiceConfig {
  aiProvider?: string;     // 'gemini' | 'openai' | 'anthropic' | 'ollama'
  aiModel?: string;
  aiBaseUrl?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  openaiApiKey?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
  ollamaModel?: string;
}

/**
 * Multi-provider LLM abstraction. Supports Gemini, OpenAI, Anthropic, and Ollama.
 * 
 * Provider initialization is lazy — the first call triggers setup based on
 * the config at that moment, allowing runtime config changes via the dashboard.
 */
export class AIService {
  private provider: LLMProvider | null = null;
  private config: AIServiceConfig;

  constructor(config: AIServiceConfig) {
    this.config = config;
    this.initializeProvider();
  }

  private initializeProvider(): void {
    const providerType = this.config.aiProvider;

    try {
      switch (providerType) {
        case 'gemini': {
          const key = this.config.geminiApiKey;
          if (key) {
            const { GoogleGenerativeAI } = require('@google/generative-ai');
            const genAI = new GoogleGenerativeAI(key.trim());
            const modelName = this.config.geminiModel || this.config.aiModel || 'gemini-3-flash-preview';
            this.provider = {
              async analyze(prompt, screenshotBase64) {
                const parts: any[] = [prompt];
                if (screenshotBase64) {
                  parts.push({ inlineData: { data: screenshotBase64, mimeType: 'image/png' } });
                }
                const model = genAI.getGenerativeModel({ model: modelName });
                const result = await model.generateContent(parts);
                return result.response.text();
              },
            };
          }
          break;
        }
        case 'openai': {
          const key = this.config.openaiApiKey;
          if (key) {
            const OpenAI = require('openai').default;
            const client = new OpenAI({ apiKey: key, baseURL: this.config.aiBaseUrl });
            const model = this.config.openaiModel || this.config.aiModel || 'gpt-4o';
            this.provider = {
              async analyze(prompt, screenshotBase64) {
                const content: any[] = [{ type: 'text', text: prompt }];
                if (screenshotBase64) {
                  content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${screenshotBase64}` } });
                }
                const response = await client.chat.completions.create({
                  model,
                  messages: [{ role: 'user', content }],
                  max_tokens: 500,
                });
                return response.choices[0].message.content || '';
              },
            };
          }
          break;
        }
        case 'anthropic': {
          const key = this.config.anthropicApiKey;
          if (key) {
            const Anthropic = require('@anthropic-ai/sdk').default;
            const client = new Anthropic({ apiKey: key });
            const model = this.config.anthropicModel || this.config.aiModel || 'claude-sonnet-4-20250514';
            this.provider = {
              async analyze(prompt, screenshotBase64) {
                const content: any[] = [{ type: 'text', text: prompt }];
                if (screenshotBase64) {
                  content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshotBase64 } });
                }
                const response = await client.messages.create({ model, max_tokens: 500, messages: [{ role: 'user', content }] });
                return (response.content[0] as any).text || '';
              },
            };
          }
          break;
        }
        case 'ollama': {
          const axios = require('axios').default;
          const baseUrl = this.config.aiBaseUrl || 'http://localhost:11434';
          const model = this.config.ollamaModel || this.config.aiModel || 'llama3';
          this.provider = {
            async analyze(prompt, screenshotBase64) {
              const response = await axios.post(`${baseUrl}/api/generate`, {
                model,
                prompt,
                images: screenshotBase64 ? [screenshotBase64] : [],
                stream: false,
              }, { timeout: 30000 });
              return response.data.response || '';
            },
          };
          break;
        }
      }
    } catch (err: any) {
      log.error(`AIService initialization error: ${err.message}`);
    }

    if (!this.provider) {
      log.warn(`No valid AI provider configured. AI features disabled.`);
    }
  }

  isEnabled(): boolean {
    return this.provider !== null;
  }

  async analyzeFailure(context: AnalysisContext): Promise<string | null> {
    // Re-initialize to pick up runtime config changes
    this.initializeProvider();
    if (!this.isEnabled()) return null;

    const prompt = this.constructPrompt(context);
    const screenshotBase64 = this.loadScreenshot(context.screenshotPath);

    try {
      return await this.provider!.analyze(prompt, screenshotBase64 || undefined);
    } catch (err: any) {
      log.error(`Analysis failed: ${err.message}`);
      return null;
    }
  }

  private constructPrompt(context: AnalysisContext): string {
    return `
You are an Elite Mobile Automation Expert and Root Cause Analyst.
Analyze this failed Appium test session and explain EXACTLY why it failed.

### Context:
- **Session ID**: ${context.sessionId}
- **Primary Failure Reason**: ${context.failureReason}

### Last 10 Commands:
${JSON.stringify(context.commandLogs, null, 2)}

### Last 50 Device Log Lines:
${context.deviceLogs.join('\n')}

### Task:
1. Identify if functional bug, flaky selector, system dialog, or infra failure.
2. If screenshot provided, look for visual clues (error popups, ANR, crash dialogs).
3. Provide concise summary (max 3 sentences) starting with "Root Cause:".
4. Suggest a specific fix.

Format: Markdown.
    `.trim();
  }

  private loadScreenshot(screenshotPath?: string): string | null {
    if (!screenshotPath) return null;
    try {
      const fs = require('fs');
      const path = require('path');
      const fullPath = path.isAbsolute(screenshotPath) ? screenshotPath : screenshotPath;
      if (!fs.existsSync(fullPath)) return null;
      return fs.readFileSync(fullPath).toString('base64');
    } catch {
      return null;
    }
  }
}
```

- [ ] **Step 4: Verify** — `cd packages/hub && pnpm test -- --grep "FailureAnalysisService"`
- [ ] **Step 5: Commit** — `git commit -m "feat(hub): add FailureAnalysisService with regex categorization and AI root-cause analysis"`

---

## Task 6: DashboardCommands

**Files:**
- Create: `packages/hub/src/dashboard/DashboardCommands.ts`
- Create: `packages/hub/test/dashboard/DashboardCommands.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/hub/test/dashboard/DashboardCommands.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { DashboardCommands } from '../../src/dashboard/DashboardCommands';

describe('DashboardCommands', () => {
  let commands: DashboardCommands;
  let mockPrisma: any;
  let mockBroadcaster: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        findUnique: sinon.stub(),
        update: sinon.stub(),
      },
      log: {
        create: sinon.stub().resolves({}),
      },
      sessionLog: {
        create: sinon.stub().resolves({}),
      },
    };
    mockBroadcaster = {
      emitSessionStopped: sinon.stub(),
    };
    commands = new DashboardCommands(mockPrisma, mockBroadcaster);
  });

  it('should detect xenon-prefixed commands', () => {
    expect(commands.isDashboardCommand('xenon: setSessionName')).to.be.true;
    expect(commands.isDashboardCommand('xe:setSessionStatus')).to.be.true;
    expect(commands.isDashboardCommand('click')).to.be.false;
  });

  it('should process setSessionName from object args', async () => {
    mockPrisma.session.update.resolves({});
    const req: any = { body: { script: 'xenon: setSessionName', args: [{ name: 'Login Test' }] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    expect(mockPrisma.session.update.calledOnce).to.be.true;
    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    expect(updateData.name).to.equal('Login Test');
    expect(res.status.calledWith(200)).to.be.true;
  });

  it('should process setSessionName from string args', async () => {
    mockPrisma.session.update.resolves({});
    const req: any = { body: { script: 'xenon: setSessionName', args: ['My Test'] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    expect(updateData.name).to.equal('My Test');
  });

  it('should process setSessionStatus and normalize "passed" to "success"', async () => {
    mockPrisma.session.update.resolves({});
    const req: any = { body: { script: 'xenon: setSessionStatus', args: [{ status: 'passed' }] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    expect(updateData.status).to.equal('success');
    expect(mockBroadcaster.emitSessionStopped.calledOnce).to.be.true;
  });

  it('should process debug command', async () => {
    const req: any = { body: { script: 'xenon: debug', args: ['something happened'] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    expect(mockPrisma.log.create.calledOnce).to.be.true;
    const logData = mockPrisma.log.create.firstCall.args[0].data;
    expect(logData.log_type).to.equal('DEBUG');
    expect(logData.message).to.equal('something happened');
  });

  it('should process addTag and append to existing tags', async () => {
    mockPrisma.session.findUnique.resolves({ tags: '["smoke"]' });
    mockPrisma.session.update.resolves({});

    const req: any = { body: { script: 'xenon: addTag', args: ['regression'] } };
    const res: any = { status: sinon.stub().returnsThis(), json: sinon.stub() };

    await commands.process('s1', req, res);

    const updateData = mockPrisma.session.update.firstCall.args[0].data;
    const tags = JSON.parse(updateData.tags);
    expect(tags).to.deep.equal(['smoke', 'regression']);
  });
});
```

- [ ] **Step 2: Implement DashboardCommands**

```typescript
// packages/hub/src/dashboard/DashboardCommands.ts
import { PrismaClient } from '@prisma/client';
import { Logger } from '@xenon/core';
import { DashboardBroadcaster } from './DashboardBroadcaster';

const log = Logger.create('DashboardCommands');

export class DashboardCommands {
  constructor(
    private prisma: PrismaClient,
    private broadcaster?: DashboardBroadcaster,
  ) {}

  isDashboardCommand(commandName: string): boolean {
    return commandName.startsWith('xenon') || commandName.startsWith('xe');
  }

  async process(sessionId: string, request: any, response: any): Promise<void> {
    const { script } = request.body;
    if (!script) return this.sendSuccess(response);

    const commandName = script.split(':')[1]?.trim();
    if (!commandName) return this.sendSuccess(response);

    log.info(`Processing command: ${commandName} for session ${sessionId}`);

    switch (commandName) {
      case 'setSessionName':
        return this.setSessionName(sessionId, request, response);
      case 'setSessionStatus':
        return this.setSessionStatus(sessionId, request, response);
      case 'debug':
        return this.debug(sessionId, request, response);
      case 'addTag':
        return this.addTag(sessionId, request, response);
      default:
        log.warn(`Unknown command: ${commandName}`);
        return this.sendSuccess(response);
    }
  }

  private sendSuccess(response: any): void {
    response.status(200).json({ value: null });
  }

  private async setSessionName(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    const name = typeof args[0] === 'object' && args[0].name ? args[0].name : args[0];
    await this.prisma.session.update({
      where: { id: sessionId },
      data: { name },
    });
    this.sendSuccess(res);
  }

  private async setSessionStatus(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    let statusArg: any = {};

    if (Array.isArray(args)) {
      statusArg = typeof args[0] === 'object' ? args[0] : { status: args[0], reason: args[1] };
    } else if (typeof args === 'object') {
      statusArg = args;
    }

    const inputStatus = (statusArg.status || '').toLowerCase();
    const validStatuses = ['success', 'failed', 'passed'];

    if (!validStatuses.includes(inputStatus)) {
      log.warn(`Invalid status: ${statusArg.status}`);
      return this.sendSuccess(res);
    }

    const normalizedStatus = inputStatus === 'passed' ? 'success' : inputStatus;

    await this.prisma.session.update({
      where: { id: sessionId },
      data: { status: normalizedStatus, failure_reason: statusArg.reason || undefined },
    });

    this.broadcaster?.emitSessionStopped({
      id: sessionId,
      status: normalizedStatus,
      failure_reason: statusArg.reason,
    });

    this.sendSuccess(res);
  }

  private async debug(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    const logData = Array.isArray(args) ? args[0] : args;
    const message = typeof logData === 'string' ? logData : logData.message || JSON.stringify(logData);

    await this.prisma.log.create({
      data: {
        session_id: sessionId,
        log_type: 'DEBUG',
        message,
      },
    });

    this.sendSuccess(res);
  }

  private async addTag(sessionId: string, req: any, res: any): Promise<void> {
    const { args } = req.body;
    const tagData = Array.isArray(args) ? args[0] : args;
    const newTag = typeof tagData === 'string' ? tagData : tagData.tag;

    if (!newTag) {
      log.warn('addTag: No tag provided');
      return this.sendSuccess(res);
    }

    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      select: { tags: true },
    });

    let existingTags: string[] = [];
    if (session?.tags) {
      try { existingTags = JSON.parse(session.tags as string); } catch { existingTags = []; }
    }

    if (!existingTags.includes(newTag)) {
      existingTags.push(newTag);
      await this.prisma.session.update({
        where: { id: sessionId },
        data: { tags: JSON.stringify(existingTags) },
      });
    }

    this.sendSuccess(res);
  }
}
```

- [ ] **Step 3: Verify** — `cd packages/hub && pnpm test -- --grep "DashboardCommands"`
- [ ] **Step 4: Commit** — `git commit -m "feat(hub): add DashboardCommands for xenon: command interception"`

---

## Task 7: DashboardEventHandler

**Files:**
- Create: `packages/hub/src/dashboard/DashboardEventHandler.ts`
- Create: `packages/hub/test/dashboard/DashboardEventHandler.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/hub/test/dashboard/DashboardEventHandler.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { DashboardEventHandler } from '../../src/dashboard/DashboardEventHandler';

describe('DashboardEventHandler', () => {
  let handler: DashboardEventHandler;
  let mockPrisma: any;
  let mockBroadcaster: any;
  let mockMetrics: any;
  let mockFailureAnalysis: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        create: sinon.stub().resolves({}),
        update: sinon.stub().resolves({}),
        findFirst: sinon.stub(),
      },
      sessionLog: {
        create: sinon.stub().resolves({}),
        findFirst: sinon.stub().resolves(null),
      },
      log: {
        create: sinon.stub().resolves({}),
      },
    };
    mockBroadcaster = {
      emitSessionStarted: sinon.stub(),
      emitSessionStopped: sinon.stub(),
      emitSessionCommand: sinon.stub(),
      emitDeviceAdded: sinon.stub(),
      emitDeviceRemoved: sinon.stub(),
      emitDeviceStatusChanged: sinon.stub(),
      emitHealingAttempt: sinon.stub(),
      emitHealingSuccess: sinon.stub(),
    };
    mockMetrics = {
      incrementSessionStart: sinon.stub(),
      incrementSessionSuccess: sinon.stub(),
      incrementSessionFailure: sinon.stub(),
      incrementHealingAttempt: sinon.stub(),
      incrementHealingSuccess: sinon.stub(),
    };
    mockFailureAnalysis = {
      analyzeSessionFailure: sinon.stub().resolves(),
    };

    handler = new DashboardEventHandler(
      mockPrisma,
      mockBroadcaster,
      mockMetrics,
      mockFailureAnalysis,
    );
  });

  describe('onSessionStarted', () => {
    it('should persist session and broadcast to dashboard', async () => {
      await handler.onSessionStarted({
        sessionId: 's1',
        buildName: 'CI Build',
        deviceUdid: 'd1',
        devicePlatform: 'android',
        deviceName: 'Pixel 7',
        nodeId: 'n1',
      });

      expect(mockPrisma.session.create.calledOnce).to.be.true;
      expect(mockBroadcaster.emitSessionStarted.calledOnce).to.be.true;
      expect(mockMetrics.incrementSessionStart.calledOnce).to.be.true;
    });
  });

  describe('onSessionStopped', () => {
    it('should mark session as SUCCESS when no errors found', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });
      mockPrisma.sessionLog.findFirst.resolves(null); // no failed commands

      await handler.onSessionStopped('s1');

      const updateData = mockPrisma.session.update.firstCall.args[0].data;
      expect(updateData.status).to.equal('success');
      expect(mockBroadcaster.emitSessionStopped.calledOnce).to.be.true;
      expect(mockMetrics.incrementSessionSuccess.calledOnce).to.be.true;
    });

    it('should mark session as FAILED when error commands exist', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });
      mockPrisma.sessionLog.findFirst.resolves({
        command_name: 'click',
        response: '{"value":{"error":"element not found"}}',
      });

      await handler.onSessionStopped('s1');

      const updateData = mockPrisma.session.update.firstCall.args[0].data;
      expect(updateData.status).to.equal('failed');
      expect(mockMetrics.incrementSessionFailure.calledOnce).to.be.true;
      expect(mockFailureAnalysis.analyzeSessionFailure.calledWith('s1')).to.be.true;
    });

    it('should respect explicit status override', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });

      await handler.onSessionStopped('s1', 'failed', 'crash detected');

      const updateData = mockPrisma.session.update.firstCall.args[0].data;
      expect(updateData.status).to.equal('failed');
      expect(updateData.failure_reason).to.equal('crash detected');
    });

    it('should be idempotent — skip duplicate stop calls', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });

      // First call starts processing
      const p1 = handler.onSessionStopped('s1');
      // Second call should be skipped
      const p2 = handler.onSessionStopped('s1');
      await Promise.all([p1, p2]);

      // Only one update should happen
      expect(mockPrisma.session.update.callCount).to.equal(1);
    });
  });

  describe('onCommandLogged', () => {
    it('should persist command log and broadcast', async () => {
      await handler.onCommandLogged({
        session_id: 's1',
        command_name: 'click',
        body: '{}',
        response: '{"value": null}',
        is_success: true,
        is_error: false,
        method: 'POST',
        url: '/session/s1/element/e1/click',
      });

      expect(mockPrisma.sessionLog.create.calledOnce).to.be.true;
      expect(mockBroadcaster.emitSessionCommand.calledOnce).to.be.true;
    });

    it('should increment healing metrics when healing info present', async () => {
      await handler.onCommandLogged({
        session_id: 's1',
        command_name: 'click',
        body: '{}',
        response: '{"value": null}',
        is_success: true,
        is_error: false,
        method: 'POST',
        url: '/session/s1/element/e1/click',
        is_healed: true,
        original_selector: '#btn',
        healed_selector: '//button',
        healing_confidence: 0.9,
      });

      expect(mockMetrics.incrementHealingAttempt.calledOnce).to.be.true;
      expect(mockMetrics.incrementHealingSuccess.calledOnce).to.be.true;
    });
  });

  describe('onDeviceAdded / onDeviceRemoved', () => {
    it('should broadcast device_added event', () => {
      handler.onDeviceAdded({ udid: 'd1', platform: 'ios', name: 'iPhone 15' });
      expect(mockBroadcaster.emitDeviceAdded.calledOnce).to.be.true;
    });

    it('should broadcast device_removed event', () => {
      handler.onDeviceRemoved({ udid: 'd1' });
      expect(mockBroadcaster.emitDeviceRemoved.calledOnce).to.be.true;
    });
  });
});
```

- [ ] **Step 2: Implement the DashboardEventHandler**

```typescript
// packages/hub/src/dashboard/DashboardEventHandler.ts
import { PrismaClient } from '@prisma/client';
import { Logger } from '@xenon/core';
import { DashboardBroadcaster } from './DashboardBroadcaster';
import { MetricsService } from './services/metrics-service';
import { FailureAnalysisService } from './FailureAnalysisService';
import { getOrCreateNewBuild } from './services/session-service';

const log = Logger.create('DashboardEventHandler');

export interface SessionStartedEvent {
  sessionId: string;
  buildName: string;
  deviceUdid: string;
  devicePlatform: string;
  deviceName: string;
  deviceVersion?: string;
  nodeId: string;
  desiredCapabilities?: string;
  sessionCapabilities?: string;
  hasLiveVideo?: boolean;
  videoRecordingEnabled?: boolean;
  isProfilingAvailable?: boolean;
  traceId?: string;
  name?: string;
}

export interface CommandLogEntry {
  session_id: string;
  command_name: string;
  body: string;
  response: string;
  is_success: boolean;
  is_error: boolean;
  method: string;
  url: string;
  title?: string;
  subtitle?: string;
  screenshot?: string | null;
  is_healed?: boolean;
  original_selector?: string | null;
  healed_selector?: string | null;
  healing_confidence?: number | null;
  span_id?: string;
  trace_id?: string;
  duration?: number | null;
}

export class DashboardEventHandler {
  // Idempotency guard for onSessionStopped
  private stoppingSessionIds = new Set<string>();

  constructor(
    private prisma: PrismaClient,
    private broadcaster: DashboardBroadcaster,
    private metrics: MetricsService,
    private failureAnalysis?: FailureAnalysisService,
  ) {}

  async onSessionStarted(event: SessionStartedEvent): Promise<void> {
    const build = await getOrCreateNewBuild(event.buildName || 'Default Build', this.prisma);

    const createData: any = {
      id: event.sessionId,
      build: build.id ? { connect: { id: build.id } } : undefined,
      name: event.name,
      desired_capabilities: event.desiredCapabilities || '{}',
      session_capabilities: event.sessionCapabilities || '{}',
      node_id: event.nodeId,
      has_live_video: event.hasLiveVideo ?? false,
      video_recording_enabled: event.videoRecordingEnabled ?? false,
      is_profiling_available: event.isProfilingAvailable ?? false,
      device_udid: event.deviceUdid,
      device_platform: event.devicePlatform,
      device_version: event.deviceVersion || '',
      device_name: event.deviceName,
      trace_id: event.traceId,
      status: 'running',
    };

    await this.prisma.session.create({ data: createData });

    this.broadcaster.emitSessionStarted({
      ...createData,
      status: 'running',
      build_name: event.buildName,
    });

    await this.metrics.incrementSessionStart();
  }

  async onSessionStopped(
    sessionId: string,
    status?: string,
    failureReason?: string,
  ): Promise<void> {
    // Idempotency guard
    if (this.stoppingSessionIds.has(sessionId)) {
      log.info(`onSessionStopped already in progress for ${sessionId}. Skipping.`);
      return;
    }
    this.stoppingSessionIds.add(sessionId);

    try {
      const session = await this.prisma.session.findFirst({ where: { id: sessionId } });
      if (!session) {
        log.warn(`Session ${sessionId} not found in database`);
        return;
      }

      const updateData: any = {
        endTime: new Date(),
        has_live_video: false,
      };

      if (status) {
        updateData.status = status;
        if (failureReason) updateData.failure_reason = failureReason;
      } else if (
        session.status === 'running' ||
        !session.status ||
        session.status === 'unmarked'
      ) {
        // Determine status from command history
        const failedCommand = await this.prisma.sessionLog.findFirst({
          where: { session_id: sessionId, is_error: true },
          orderBy: { createdAt: 'desc' },
        });

        if (failedCommand) {
          updateData.status = 'failed';
          updateData.failure_reason = `Command failed: ${failedCommand.command_name}`;
        } else {
          updateData.status = 'success';
        }
      } else {
        updateData.status = session.status;
      }

      await this.prisma.session.update({
        where: { id: sessionId },
        data: updateData,
      });

      this.broadcaster.emitSessionStopped({
        id: sessionId,
        status: updateData.status,
        failure_reason: updateData.failure_reason || session.failure_reason,
      });

      // Metrics
      if (updateData.status === 'success') {
        await this.metrics.incrementSessionSuccess();
      } else if (updateData.status === 'failed') {
        await this.metrics.incrementSessionFailure();

        // Async failure analysis (fire-and-forget)
        if (this.failureAnalysis) {
          this.failureAnalysis.analyzeSessionFailure(sessionId).catch((err) =>
            log.warn(`Failure analysis skipped for ${sessionId}: ${err.message}`),
          );
        }
      }
    } finally {
      this.stoppingSessionIds.delete(sessionId);
    }
  }

  async onCommandLogged(entry: CommandLogEntry): Promise<void> {
    await this.prisma.sessionLog.create({ data: entry as any });

    this.broadcaster.emitSessionCommand({
      session_id: entry.session_id,
      ...entry,
    });

    // Healing metrics
    if (entry.is_healed) {
      await this.metrics.incrementHealingAttempt();
      if (entry.is_success) {
        await this.metrics.incrementHealingSuccess();
      }
    }
  }

  async onDebugLog(sessionId: string, message: string): Promise<void> {
    await this.prisma.log.create({
      data: {
        session_id: sessionId,
        log_type: 'DEBUG',
        message,
      },
    });
  }

  onDeviceAdded(device: { udid: string; platform: string; [key: string]: any }): void {
    this.broadcaster.emitDeviceAdded(device);
  }

  onDeviceRemoved(device: { udid: string; [key: string]: any }): void {
    this.broadcaster.emitDeviceRemoved(device);
  }

  onDeviceStatusChanged(device: { udid: string; [key: string]: any }): void {
    this.broadcaster.emitDeviceStatusChanged(device);
  }
}
```

- [ ] **Step 3: Verify** — `cd packages/hub && pnpm test -- --grep "DashboardEventHandler"`
- [ ] **Step 4: Commit** — `git commit -m "feat(hub): add DashboardEventHandler bridging internal events to broadcasts and DB"`

---

## Task 8: Wire dashboard into Hub server

**Files:**
- Modify: `packages/hub/src/server.ts`
- Modify: `packages/hub/src/index.ts`

- [ ] **Step 1: Mount dashboard router and initialize broadcaster**

```typescript
// In packages/hub/src/server.ts — add to createServer() function:

import { createDashboardRouter } from './routers/dashboard.router';
import { DashboardBroadcaster } from './dashboard/DashboardBroadcaster';
import { DashboardEventHandler } from './dashboard/DashboardEventHandler';
import { FailureAnalysisService } from './dashboard/FailureAnalysisService';
import { MetricsService } from './dashboard/services/metrics-service';
import { WebConfigService } from './dashboard/services/config-service';
import { AIService } from './services/AIService';

// Inside createServer():
//   const metricsService = new MetricsService(prisma);
//   const configService = new WebConfigService(prisma);
//   const aiService = new AIService(config);
//   const failureAnalysis = new FailureAnalysisService(prisma, aiService);
//
//   // Mount dashboard router
//   app.use('/xenon/api/dashboard', createDashboardRouter(prisma, {
//     configService,
//     metricsService,
//     getHubConfig: () => config,
//     getDeviceStats: async () => {
//       const devices = await deviceStore.getAllDevices();
//       return {
//         total: devices.length,
//         busy: devices.filter(d => d.busy).length,
//         offline: devices.filter(d => d.offline).length,
//       };
//     },
//     getActiveSessionCount: () => sessionManager.getActiveCount(),
//   }));
//
//   // Initialize broadcaster after Socket.io setup
//   const broadcaster = new DashboardBroadcaster(io);
//   const eventHandler = new DashboardEventHandler(prisma, broadcaster, metricsService, failureAnalysis);
//
//   // Handle dashboard client registration
//   io.on('connection', (socket) => {
//     socket.on('register_dashboard', () => {
//       socket.join('dashboard');
//     });
//   });
//
//   // Export eventHandler for use by SessionRouter and NodeRegistry
//   return { app, server, io, eventHandler, broadcaster };
```

- [ ] **Step 2: Wire zombie cleanup on startup**

```typescript
// In packages/hub/src/index.ts — during startup:

import { cleanupZombieSessions } from './dashboard/services/session-service';

// After prisma.$connect():
//   await cleanupZombieSessions([], prisma);
```

- [ ] **Step 3: Verify** — `cd packages/hub && pnpm build` (ensures all imports resolve)
- [ ] **Step 4: Commit** — `git commit -m "feat(hub): wire dashboard services into Hub server startup"`

---

## Self-Review Checklist

Before marking this plan complete, verify:

- [ ] All 8 tasks have passing tests
- [ ] `pnpm build` succeeds for `@xenon/hub` with no type errors
- [ ] `pnpm test` passes all dashboard specs
- [ ] REST endpoints match the existing plugin routes:
  - `GET /xenon/api/dashboard/session` (with `?buildId=`, `?status=`, `?platform=`, `?query=` filters)
  - `GET /xenon/api/dashboard/build` (with session count rollups)
  - `GET /xenon/api/dashboard/session/:id/session_log`
  - `GET /xenon/api/dashboard/session/:id/logs/device`
  - `GET /xenon/api/dashboard/session/:id/logs/debug`
  - `GET /xenon/api/dashboard/session/:id/profiling`
  - `GET /xenon/api/dashboard/config`
  - `POST /xenon/api/dashboard/config`
  - `POST /xenon/api/dashboard/config/reset-metrics`
  - `GET /xenon/api/dashboard/metrics`
- [ ] Socket.io events match existing enum: `session_started`, `session_stopped`, `session_command`, `node_connected`, `node_disconnected`
- [ ] New events added: `device_added`, `device_removed`, `device_status_changed`, `healing_attempt`, `healing_success`
- [ ] FailureAnalysisService categorizes all 7 error patterns: `ELEMENT_NOT_FOUND`, `APP_CRASH`, `TIMEOUT`, `PERMISSION_BLOCKED`, `WDA_FAILURE`, `XENON_COMMAND_FAILURE`, `SYSTEM_OVERLOAD`
- [ ] AI analysis is optional — gracefully skipped when no provider configured
- [ ] DashboardCommands handles: `setSessionName`, `setSessionStatus`, `debug`, `addTag`
- [ ] `onSessionStopped` is idempotent (Set-based guard prevents duplicate processing)
- [ ] Session guard middleware allows `manual_` prefixed sessions without DB lookup
- [ ] Metrics output is Prometheus-compatible text format
- [ ] No secrets (API keys) are returned in config endpoint — only boolean `*Set` flags
- [ ] Build warm-window logic (30 min) is preserved from existing plugin
