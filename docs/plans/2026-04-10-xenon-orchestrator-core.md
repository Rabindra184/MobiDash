# Xenon Orchestrator — Plan 1: Monorepo + @xenon/core

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create the `xenon-orchestrator` monorepo and the `@xenon/core` package containing all shared types, event contracts, device managers (with bug fixes), healing logic (including ResilioTree + locator generation), DeviceLockManager, full IDeviceManager interface, ProcessRegistry, logger, and Prisma schema.

**Architecture:** pnpm workspaces + Turborepo monorepo. `@xenon/core` has zero runtime dependency on Express, Socket.io, or Appium — pure shared logic. Device manager bug fixes (per-device timeout, PID tracking) are applied during port from the existing plugin at `/Users/rabindrabiswal/Workspace/XAenon/xenon`.

**Tech Stack:** TypeScript 5.5, pnpm 9, Turborepo 2, Mocha + Chai + Sinon, Prisma 5, SQLite (dev) / PostgreSQL (prod)

---

## File Map

```
/Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/   ← NEW repo root
├── pnpm-workspace.yaml
├── turbo.json
├── package.json
├── tsconfig.base.json
├── .gitignore
├── .npmrc
└── packages/
    └── core/
        ├── package.json
        ├── tsconfig.json
        ├── .mocharc.json
        ├── prisma/
        │   └── schema.prisma
        └── src/
            ├── index.ts                          ← barrel exports
            ├── logger.ts                         ← ported + secret redaction enforced
            ├── events/
            │   └── index.ts                      ← WebSocket event contracts (NEW)
            ├── interfaces/
            │   ├── IDevice.ts
            │   ├── IDeviceManager.ts             ← full 36+ method contract from plugin
            │   ├── ISession.ts
            │   └── INode.ts
            ├── enums/
            │   └── index.ts
            ├── process/
            │   └── ProcessRegistry.ts            ← NEW: PID tracking for spawned processes
            ├── db/
            │   └── index.ts                      ← Prisma client singleton
            ├── di/
            │   └── Container.ts                  ← lightweight DI container (TypeDI replacement)
            ├── device-managers/
            │   ├── AndroidDeviceManager.ts       ← ported + per-device 10s timeout fix
            │   ├── IOSDeviceManager.ts           ← ported + process cleanup fix
            │   └── DeviceLockManager.ts          ← mutual exclusion for device access
            └── healing/
                ├── types.ts                      ← HealingTier enum, HealedElement, HealingContext, HealingProvider
                ├── HealingOrchestrator.ts        ← ported as-is
                ├── ResilioTreeHealingProvider.ts  ← ported: path-based recovery using resiliotree
                ├── HealedLocatorGenerator.ts      ← generates candidate XPath locators for healed nodes
                ├── FuzzyXmlHealingProvider.ts    ← ported as-is
                ├── OcrHealingProvider.ts         ← ported as-is
                ├── VisualAiHealingProvider.ts    ← ported as-is
                ├── LlmHealingProvider.ts         ← ported as-is
                └── HealEtalonService.ts          ← ported as-is
        └── test/
            ├── events.spec.ts
            ├── logger.spec.ts
            ├── process/
            │   └── ProcessRegistry.spec.ts
            ├── device-managers/
            │   ├── AndroidDeviceManager.spec.ts
            │   ├── IOSDeviceManager.spec.ts
            │   └── DeviceLockManager.spec.ts
            ├── healing/
            │   ├── HealingOrchestrator.spec.ts
            │   ├── types.spec.ts
            │   ├── ResilioTreeHealingProvider.spec.ts
            │   └── HealedLocatorGenerator.spec.ts
            └── interfaces/
                └── IDeviceManager.spec.ts
```

---

## Task 1: Create the monorepo root

**Files:**
- Create: `xenon-orchestrator/pnpm-workspace.yaml`
- Create: `xenon-orchestrator/turbo.json`
- Create: `xenon-orchestrator/package.json`
- Create: `xenon-orchestrator/tsconfig.base.json`
- Create: `xenon-orchestrator/.gitignore`
- Create: `xenon-orchestrator/.npmrc`

- [ ] **Step 1: Create repo directory**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
git init
```

- [ ] **Step 2: Create `.npmrc`**

```
# xenon-orchestrator/.npmrc
shamefully-hoist=false
strict-peer-dependencies=false
```

- [ ] **Step 3: Create `pnpm-workspace.yaml`**

```yaml
# xenon-orchestrator/pnpm-workspace.yaml
packages:
  - 'packages/*'
```

- [ ] **Step 4: Create `turbo.json`**

```json
{
  "$schema": "https://turbo.build/schema.json",
  "tasks": {
    "build": {
      "dependsOn": ["^build"],
      "outputs": ["dist/**"]
    },
    "test": {
      "dependsOn": ["^build"],
      "cache": false
    },
    "lint": {
      "cache": false
    },
    "clean": {
      "cache": false
    }
  }
}
```

- [ ] **Step 5: Create root `package.json`**

```json
{
  "name": "xenon-orchestrator",
  "version": "0.1.0",
  "private": true,
  "engines": {
    "node": ">=18.0.0",
    "pnpm": ">=9.0.0"
  },
  "scripts": {
    "build": "turbo run build",
    "test": "turbo run test",
    "lint": "turbo run lint",
    "clean": "turbo run clean && rm -rf node_modules"
  },
  "devDependencies": {
    "turbo": "^2.0.0",
    "typescript": "^5.5.4",
    "@types/node": "^20.0.0"
  }
}
```

- [ ] **Step 6: Create `tsconfig.base.json`**

```json
{
  "compilerOptions": {
    "target": "ES2020",
    "module": "commonjs",
    "lib": ["ES2020"],
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "resolveJsonModule": true,
    "forceConsistentCasingInFileNames": true
  }
}
```

- [ ] **Step 7: Create `.gitignore`**

```
node_modules/
dist/
*.db
*.db-journal
.env
.env.local
.turbo/
coverage/
```

- [ ] **Step 8: Install root dependencies**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm install
```

Expected: `node_modules/` created at root, no errors.

- [ ] **Step 9: Commit**

```bash
git add .
git commit -m "chore: initialize xenon-orchestrator monorepo with pnpm workspaces + turborepo"
```

---

## Task 2: Create `@xenon/core` package skeleton

**Files:**
- Create: `packages/core/package.json`
- Create: `packages/core/tsconfig.json`
- Create: `packages/core/.mocharc.json`
- Create: `packages/core/src/index.ts`

- [ ] **Step 1: Create directory structure**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/src
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/test
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/prisma
```

- [ ] **Step 2: Create `packages/core/package.json`**

```json
{
  "name": "@xenon/core",
  "version": "0.1.0",
  "description": "Shared types, device managers, healing logic, and event contracts for Xenon Orchestrator",
  "main": "dist/index.js",
  "types": "dist/index.d.ts",
  "scripts": {
    "build": "tsc --project tsconfig.json",
    "test": "mocha",
    "lint": "eslint src test --ext .ts",
    "clean": "rm -rf dist"
  },
  "dependencies": {
    "appium-adb": "^11.0.0",
    "node-simctl": "^7.3.0",
    "appium-ios-device": "^2.7.6",
    "tesseract.js": "^7.0.0",
    "@anthropic-ai/sdk": "^0.72.1",
    "@google/generative-ai": "^0.24.1",
    "openai": "^4.0.0",
    "@prisma/client": "^5.4.1",
    "prisma": "^5.4.1",
    "async-lock": "^1.4.1",
    "lodash": "^4.17.21",
    "axios": "^1.7.0",
    "zod": "^4.3.6",
    "resiliotree": "^1.1.3",
    "@devicefarmer/adbkit": "^3.2.5",
    "@ffmpeg-installer/ffmpeg": "^1.1.0",
    "sharp": "^0.34.5",
    "tcp-port-used": "^1.0.2",
    "reflect-metadata": "^0.1.13",
    "semver": "^7.5.4",
    "node-schedule": "^2.1.1",
    "@xmldom/xmldom": "^0.8.10",
    "xpath": "^0.0.34"
  },
  "devDependencies": {
    "@types/chai": "^4.3.0",
    "@types/lodash": "^4.14.0",
    "@types/mocha": "^10.0.0",
    "@types/node": "^20.0.0",
    "@types/sinon": "^17.0.0",
    "@types/async-lock": "^1.4.0",
    "chai": "^4.4.0",
    "mocha": "^10.4.0",
    "sinon": "^18.0.0",
    "ts-node": "^10.9.0",
    "typescript": "^5.5.4"
  }
}
```

- [ ] **Step 3: Create `packages/core/tsconfig.json`**

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "rootDir": "src",
    "outDir": "dist"
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist", "test"]
}
```

- [ ] **Step 4: Create `packages/core/.mocharc.json`**

```json
{
  "require": ["ts-node/register"],
  "spec": "test/**/*.spec.ts",
  "timeout": 60000,
  "exit": true
}
```

- [ ] **Step 5: Create empty barrel `packages/core/src/index.ts`**

```typescript
// Populated in Task 11 — leave empty for now
export {};
```

- [ ] **Step 6: Install core dependencies**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm install
```

- [ ] **Step 7: Verify TypeScript compiles**

```bash
cd packages/core
pnpm run build
```

Expected: `dist/` created with `index.js` and `index.d.ts`. No errors.

- [ ] **Step 8: Commit**

```bash
git add packages/core/
git commit -m "feat(core): add @xenon/core package skeleton"
```

---

## Task 3: WebSocket event contracts

**Files:**
- Create: `packages/core/src/events/index.ts`
- Create: `packages/core/test/events.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/events.spec.ts
import { expect } from 'chai';
import {
  NodeEvents,
  HubEvents,
  AllocatePayload,
  SessionStartedPayload,
  SessionEndedPayload,
  RegisterPayload,
  DeviceInfo,
} from '../src/events';

describe('WebSocket Event Contracts', () => {
  describe('NodeEvents', () => {
    it('should export all required node event names', () => {
      expect(NodeEvents.REGISTER).to.equal('node:register');
      expect(NodeEvents.HEARTBEAT).to.equal('node:heartbeat');
      expect(NodeEvents.DEVICE_UPDATE).to.equal('node:device_update');
      expect(NodeEvents.SESSION_STARTED).to.equal('node:session_started');
      expect(NodeEvents.SESSION_ENDED).to.equal('node:session_ended');
    });
  });

  describe('HubEvents', () => {
    it('should export all required hub event names', () => {
      expect(HubEvents.ALLOCATE).to.equal('hub:allocate');
      expect(HubEvents.RELEASE).to.equal('hub:release');
      expect(HubEvents.NODE_ACK).to.equal('hub:node_ack');
      expect(HubEvents.NODE_REJECTED).to.equal('hub:node_rejected');
    });
  });

  describe('AllocatePayload shape', () => {
    it('should accept a valid AllocatePayload', () => {
      const payload: AllocatePayload = {
        sessionId: 'sess-1',
        deviceUdid: 'emulator-5554',
        capabilities: { platformName: 'Android' },
        traceId: 'trace-abc123',
      };
      expect(payload.sessionId).to.equal('sess-1');
      expect(payload.traceId).to.equal('trace-abc123');
    });
  });

  describe('RegisterPayload shape', () => {
    it('should accept a valid RegisterPayload', () => {
      const device: DeviceInfo = {
        udid: 'emulator-5554',
        platform: 'ANDROID',
        version: '14',
        name: 'Pixel 6',
        status: 'FREE',
      };
      const payload: RegisterPayload = {
        nodeId: 'node-1',
        host: 'localhost',
        port: 4724,
        devices: [device],
      };
      expect(payload.devices).to.have.length(1);
      expect(payload.devices[0].platform).to.equal('ANDROID');
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "WebSocket Event Contracts"
```

Expected: FAIL — `Cannot find module '../src/events'`

- [ ] **Step 3: Create `packages/core/src/events/index.ts`**

```typescript
export const NodeEvents = {
  REGISTER:        'node:register',
  HEARTBEAT:       'node:heartbeat',
  DEVICE_UPDATE:   'node:device_update',
  SESSION_STARTED: 'node:session_started',
  SESSION_ENDED:   'node:session_ended',
} as const;

export const HubEvents = {
  ALLOCATE:      'hub:allocate',
  RELEASE:       'hub:release',
  NODE_ACK:      'hub:node_ack',
  NODE_REJECTED: 'hub:node_rejected',
} as const;

export type NodeEvent = typeof NodeEvents[keyof typeof NodeEvents];
export type HubEvent  = typeof HubEvents[keyof typeof HubEvents];

export interface DeviceInfo {
  udid:     string;
  platform: 'ANDROID' | 'IOS';
  version:  string;
  name:     string;
  status:   'FREE' | 'BUSY' | 'OFFLINE' | 'BLOCKED';
}

export interface RegisterPayload {
  nodeId:  string;
  host:    string;
  port:    number;
  devices: DeviceInfo[];
}

export interface HeartbeatPayload {
  nodeId:      string;
  timestamp:   number;
  deviceCount: number;
}

export interface DeviceUpdatePayload {
  nodeId:  string;
  devices: DeviceInfo[];
}

export interface AllocatePayload {
  sessionId:    string;
  deviceUdid:   string;
  capabilities: Record<string, unknown>;
  traceId:      string;
}

export interface SessionStartedPayload {
  sessionId:       string;
  appiumSessionId: string;
  appiumUrl:       string;
}

export interface SessionEndedPayload {
  sessionId: string;
  status:    'PASSED' | 'FAILED';
  reason?:   string;
}

export interface ReleasePayload {
  sessionId:   string;
  deviceUdid:  string;
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "WebSocket Event Contracts"
```

Expected: PASS — 4 passing

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/events/ packages/core/test/events.spec.ts
git commit -m "feat(core): add typed WebSocket event contracts for Hub-Node communication"
```

---

## Task 4: Shared interfaces and enums

**Files:**
- Create: `packages/core/src/enums/index.ts`
- Create: `packages/core/src/interfaces/IDevice.ts`
- Create: `packages/core/src/interfaces/ISession.ts`
- Create: `packages/core/src/interfaces/INode.ts`

- [ ] **Step 1: Create `packages/core/src/enums/index.ts`**

```typescript
export enum Platform {
  ANDROID = 'ANDROID',
  IOS     = 'IOS',
}

export enum DeviceStatus {
  FREE     = 'FREE',
  BUSY     = 'BUSY',
  OFFLINE  = 'OFFLINE',
  BLOCKED  = 'BLOCKED',
}

export enum SessionStatus {
  PENDING   = 'PENDING',
  ALLOCATED = 'ALLOCATED',
  RUNNING   = 'RUNNING',
  PASSED    = 'PASSED',
  FAILED    = 'FAILED',
}

export enum NodeStatus {
  ONLINE  = 'ONLINE',
  OFFLINE = 'OFFLINE',
  DEAD    = 'DEAD',
}
```

- [ ] **Step 2: Create `packages/core/src/interfaces/IDevice.ts`**

```typescript
import { DeviceStatus, Platform } from '../enums';

export interface IDevice {
  id:         string;
  udid:       string;
  nodeId:     string;
  platform:   Platform;
  version:    string;
  name:       string;
  status:     DeviceStatus;
  lastUsedAt: Date | null;
}
```

- [ ] **Step 3: Create `packages/core/src/interfaces/ISession.ts`**

```typescript
import { SessionStatus } from '../enums';

export interface ISession {
  id:           string;
  nodeId:       string;
  deviceId:     string;
  status:       SessionStatus;
  capabilities: Record<string, unknown>;
  appiumUrl:    string | null;
  failReason:   string | null;
  createdAt:    Date;
  startedAt:    Date | null;
  endedAt:      Date | null;
}
```

- [ ] **Step 4: Create `packages/core/src/interfaces/INode.ts`**

```typescript
import { NodeStatus } from '../enums';
import { IDevice }    from './IDevice';

export interface INode {
  id:            string;
  host:          string;
  port:          number;
  status:        NodeStatus;
  lastHeartbeat: Date;
  connectedAt:   Date;
  devices:       IDevice[];
}
```

- [ ] **Step 5: Build to confirm types are valid**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm run build
```

Expected: Compiles cleanly. No TypeScript errors.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/enums/ packages/core/src/interfaces/
git commit -m "feat(core): add shared enums and interfaces (IDevice, ISession, INode)"
```

---

## Task 5: ProcessRegistry

New component — tracks all spawned child processes so they are guaranteed to be killed on shutdown or crash. This fixes the zombie process bug in the existing plugin.

**Files:**
- Create: `packages/core/src/process/ProcessRegistry.ts`
- Create: `packages/core/test/process/ProcessRegistry.spec.ts`

- [ ] **Step 1: Create test directory**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/test/process
```

- [ ] **Step 2: Write the failing test**

```typescript
// packages/core/test/process/ProcessRegistry.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { EventEmitter } from 'events';
import { ProcessRegistry } from '../../src/process/ProcessRegistry';

function makeProc(pid = 1234): any {
  const emitter = new EventEmitter() as any;
  emitter.pid     = pid;
  emitter.killed  = false;
  emitter.kill    = sinon.stub().callsFake(() => { emitter.killed = true; });
  return emitter;
}

describe('ProcessRegistry', () => {
  let registry: ProcessRegistry;

  beforeEach(() => { registry = new ProcessRegistry(); });

  it('should start empty', () => {
    expect(registry.size()).to.equal(0);
  });

  it('should register a process and increase size', () => {
    registry.register('proc-1', makeProc());
    expect(registry.size()).to.equal(1);
  });

  it('should auto-remove a process when it exits', (done) => {
    const proc = makeProc();
    registry.register('proc-1', proc);
    proc.emit('exit', 0);
    setImmediate(() => {
      expect(registry.size()).to.equal(0);
      done();
    });
  });

  it('should kill a registered process by id', () => {
    const proc = makeProc();
    registry.register('proc-1', proc);
    registry.kill('proc-1');
    expect(proc.kill.calledOnce).to.be.true;
    expect(registry.size()).to.equal(0);
  });

  it('should not throw when killing an unknown id', () => {
    expect(() => registry.kill('nonexistent')).not.to.throw();
  });

  it('should kill all registered processes', () => {
    const proc1 = makeProc(1);
    const proc2 = makeProc(2);
    registry.register('a', proc1);
    registry.register('b', proc2);
    registry.killAll();
    expect(proc1.kill.calledOnce).to.be.true;
    expect(proc2.kill.calledOnce).to.be.true;
    expect(registry.size()).to.equal(0);
  });

  it('should not call kill on an already-killed process', () => {
    const proc = makeProc();
    proc.killed = true;
    registry.register('proc-1', proc);
    registry.killAll();
    expect(proc.kill.called).to.be.false;
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "ProcessRegistry"
```

Expected: FAIL — `Cannot find module '../../src/process/ProcessRegistry'`

- [ ] **Step 4: Create `packages/core/src/process/ProcessRegistry.ts`**

```typescript
import type { ChildProcess } from 'child_process';

export class ProcessRegistry {
  private readonly procs: Map<string, ChildProcess> = new Map();

  register(id: string, proc: ChildProcess): void {
    this.procs.set(id, proc);
    proc.on('exit', () => { this.procs.delete(id); });
  }

  kill(id: string): void {
    const proc = this.procs.get(id);
    if (proc && !proc.killed) {
      proc.kill('SIGTERM');
    }
    this.procs.delete(id);
  }

  killAll(): void {
    for (const [, proc] of this.procs) {
      if (!proc.killed) {
        proc.kill('SIGTERM');
      }
    }
    this.procs.clear();
  }

  size(): number {
    return this.procs.size;
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

```bash
pnpm test -- --grep "ProcessRegistry"
```

Expected: PASS — 7 passing

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/process/ packages/core/test/process/
git commit -m "feat(core): add ProcessRegistry for guaranteed child process cleanup"
```

---

## Task 6: Logger with secret redaction

**Files:**
- Create: `packages/core/src/logger.ts`
- Create: `packages/core/test/logger.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/logger.spec.ts
import { expect } from 'chai';
import { createLogger, redactSecrets } from '../src/logger';

describe('Logger', () => {
  describe('redactSecrets', () => {
    it('should redact Authorization header values', () => {
      const input  = 'Authorization: Bearer my-secret-token-abc';
      const result = redactSecrets(input);
      expect(result).to.include('[REDACTED]');
      expect(result).not.to.include('my-secret-token-abc');
    });

    it('should redact XENON_NODE_TOKEN values', () => {
      const input  = 'XENON_NODE_TOKEN=super-secret-value';
      const result = redactSecrets(input);
      expect(result).not.to.include('super-secret-value');
    });

    it('should redact XENON_API_KEY values', () => {
      const input  = '{"XENON_API_KEY": "sk-12345678"}';
      const result = redactSecrets(input);
      expect(result).not.to.include('sk-12345678');
    });

    it('should leave non-secret strings unchanged', () => {
      const input  = 'Starting device discovery for Android';
      const result = redactSecrets(input);
      expect(result).to.equal(input);
    });
  });

  describe('createLogger', () => {
    it('should create a logger with a scope', () => {
      const logger = createLogger('TestScope');
      expect(logger).to.have.property('info');
      expect(logger).to.have.property('error');
      expect(logger).to.have.property('debug');
      expect(logger).to.have.property('warn');
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test -- --grep "Logger"
```

Expected: FAIL — `Cannot find module '../src/logger'`

- [ ] **Step 3: Create `packages/core/src/logger.ts`**

```typescript
const SECRET_PATTERNS: RegExp[] = [
  /Authorization:\s*\S+\s+(\S+)/gi,
  /XENON_NODE_TOKEN\s*[=:]\s*(\S+)/gi,
  /XENON_API_KEY['":\s]+([^"',\s}]+)/gi,
  /"token"\s*:\s*"([^"]+)"/gi,
  /"password"\s*:\s*"([^"]+)"/gi,
];

export function redactSecrets(input: string): string {
  let result = input;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, (match, secret) =>
      match.replace(secret, '[REDACTED]')
    );
  }
  return result;
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface ScopedLogger {
  debug: (msg: string, ...args: unknown[]) => void;
  info:  (msg: string, ...args: unknown[]) => void;
  warn:  (msg: string, ...args: unknown[]) => void;
  error: (msg: string, ...args: unknown[]) => void;
}

function write(level: LogLevel, scope: string, msg: string, args: unknown[]): void {
  const redacted = redactSecrets(msg);
  const prefix   = `[${new Date().toISOString()}] [${level.toUpperCase()}] [${scope}]`;
  const extra    = args.length > 0 ? ' ' + args.map(String).map(redactSecrets).join(' ') : '';
  // eslint-disable-next-line no-console
  console[level === 'debug' ? 'log' : level](`${prefix} ${redacted}${extra}`);
}

export function createLogger(scope: string): ScopedLogger {
  return {
    debug: (msg, ...args) => write('debug', scope, msg, args),
    info:  (msg, ...args) => write('info',  scope, msg, args),
    warn:  (msg, ...args) => write('warn',  scope, msg, args),
    error: (msg, ...args) => write('error', scope, msg, args),
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "Logger"
```

Expected: PASS — 5 passing

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/logger.ts packages/core/test/logger.spec.ts
git commit -m "feat(core): add logger with secret redaction for token and API key values"
```

---

## Task 7: AndroidDeviceManager (port + per-device timeout fix)

The critical bug: `Promise.all()` in the existing plugin hangs if one device's info query stalls. Fix: wrap each device query with a 10-second timeout using `Promise.race`.

**Files:**
- Create: `packages/core/src/device-managers/AndroidDeviceManager.ts`
- Create: `packages/core/test/device-managers/AndroidDeviceManager.spec.ts`

Reference source: `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/AndroidDeviceManager.ts`

- [ ] **Step 1: Create test directory**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/test/device-managers
```

- [ ] **Step 2: Write the failing tests**

```typescript
// packages/core/test/device-managers/AndroidDeviceManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { withDeviceTimeout } from '../../src/device-managers/AndroidDeviceManager';

describe('AndroidDeviceManager', () => {
  describe('withDeviceTimeout', () => {
    it('should resolve with the value if the promise resolves within the timeout', async () => {
      const fast = Promise.resolve('result');
      const result = await withDeviceTimeout(fast, 1000);
      expect(result).to.equal('result');
    });

    it('should resolve with undefined if the promise exceeds the timeout', async () => {
      const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 500));
      const result = await withDeviceTimeout(slow, 50);
      expect(result).to.be.undefined;
    });

    it('should resolve with undefined if the promise rejects', async () => {
      const failing = Promise.reject(new Error('adb crashed'));
      const result = await withDeviceTimeout(failing, 1000);
      expect(result).to.be.undefined;
    });
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

```bash
pnpm test -- --grep "AndroidDeviceManager"
```

Expected: FAIL — `Cannot find module '../../src/device-managers/AndroidDeviceManager'`

- [ ] **Step 4: Read the existing plugin's AndroidDeviceManager**

Open and read: `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/AndroidDeviceManager.ts`

Port the full class. Apply the fix in the device discovery loop (find the `Promise.all` call and replace with the pattern below):

**The fix to apply during port:**

Find this pattern in the source:
```typescript
const processedDevices = await Promise.all(deviceProcessingPromises);
```

Replace with:
```typescript
const processedDevices = await Promise.all(
  deviceProcessingPromises.map((p) => withDeviceTimeout(p, 10_000))
);
const validDevices = processedDevices.filter((d): d is IDevice => d !== undefined);
```

- [ ] **Step 5: Create `packages/core/src/device-managers/AndroidDeviceManager.ts`**

Start with this header (which exports the timeout utility the test needs), then paste the ported class below it:

```typescript
import type { IDevice } from '../interfaces/IDevice';
import { createLogger }  from '../logger';
import { ProcessRegistry } from '../process/ProcessRegistry';

const log = createLogger('AndroidDeviceManager');

/**
 * Wraps a device info promise with a timeout.
 * Returns undefined if the promise takes longer than timeoutMs or rejects.
 * This prevents one slow device from stalling the entire discovery cycle.
 */
export async function withDeviceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T | undefined> {
  return Promise.race([
    promise.catch(() => undefined as undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
  ]);
}

// --- Port the rest of the class from the existing plugin below this line ---
// Source: /Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/AndroidDeviceManager.ts
// Apply withDeviceTimeout to every per-device info call in the discovery loop.
// Replace: await Promise.all(deviceProcessingPromises)
// With:    await Promise.all(deviceProcessingPromises.map(p => withDeviceTimeout(p, 10_000)))
```

- [ ] **Step 6: Run test to verify it passes**

```bash
pnpm test -- --grep "AndroidDeviceManager"
```

Expected: PASS — 3 passing

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/device-managers/AndroidDeviceManager.ts \
        packages/core/test/device-managers/AndroidDeviceManager.spec.ts
git commit -m "feat(core): port AndroidDeviceManager with per-device 10s discovery timeout fix"
```

---

## Task 8: IOSDeviceManager (port + process cleanup fix)

**Files:**
- Create: `packages/core/src/device-managers/IOSDeviceManager.ts`
- Create: `packages/core/test/device-managers/IOSDeviceManager.spec.ts`

Reference source: `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/IOSDeviceManager.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/device-managers/IOSDeviceManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { IOSDeviceManager } from '../../src/device-managers/IOSDeviceManager';
import { ProcessRegistry }  from '../../src/process/ProcessRegistry';

describe('IOSDeviceManager', () => {
  let registry: ProcessRegistry;
  let manager: IOSDeviceManager;

  beforeEach(() => {
    registry = new ProcessRegistry();
    manager  = new IOSDeviceManager(registry);
  });

  afterEach(() => sinon.restore());

  it('should instantiate without throwing', () => {
    expect(manager).to.be.instanceOf(IOSDeviceManager);
  });

  it('should expose a processRegistry', () => {
    expect((manager as any).processRegistry).to.equal(registry);
  });

  it('should kill all processes on shutdown via registry', () => {
    const killAllStub = sinon.stub(registry, 'killAll');
    manager.shutdown();
    expect(killAllStub.calledOnce).to.be.true;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test -- --grep "IOSDeviceManager"
```

Expected: FAIL — `Cannot find module '../../src/device-managers/IOSDeviceManager'`

- [ ] **Step 3: Create `packages/core/src/device-managers/IOSDeviceManager.ts`**

Port from `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/IOSDeviceManager.ts`.

Apply these changes during port:
1. Accept `ProcessRegistry` in constructor instead of spawning untracked processes
2. Replace every `spawn(...)` call with:
   ```typescript
   const proc = spawn(command, args, options);
   this.processRegistry.register(`ios-${uniqueId}`, proc);
   ```
3. Add a `shutdown()` method:
   ```typescript
   shutdown(): void {
     this.processRegistry.killAll();
   }
   ```

Header to start the file with:
```typescript
import { spawn }           from 'child_process';
import { createLogger }    from '../logger';
import { ProcessRegistry } from '../process/ProcessRegistry';
import type { IDevice }    from '../interfaces/IDevice';

const log = createLogger('IOSDeviceManager');

export class IOSDeviceManager {
  constructor(private readonly processRegistry: ProcessRegistry) {}

  shutdown(): void {
    this.processRegistry.killAll();
  }

  // --- Port rest of class from existing plugin below ---
  // Source: /Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/IOSDeviceManager.ts
  // Register every spawned process via this.processRegistry.register(id, proc)
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "IOSDeviceManager"
```

Expected: PASS — 3 passing

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/device-managers/IOSDeviceManager.ts \
        packages/core/test/device-managers/IOSDeviceManager.spec.ts
git commit -m "feat(core): port IOSDeviceManager with ProcessRegistry for guaranteed cleanup"
```

---

## Task 9: Port HealingOrchestrator

**Files:**
- Create: `packages/core/src/healing/` (6 files — port as-is)
- Create: `packages/core/test/healing/HealingOrchestrator.spec.ts`

Reference sources:
- `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/`

- [ ] **Step 1: Create healing directory**

```bash
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/src/healing
mkdir -p /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core/test/healing
```

- [ ] **Step 2: Write the failing test**

```typescript
// packages/core/test/healing/HealingOrchestrator.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { HealingOrchestrator } from '../../src/healing/HealingOrchestrator';

describe('HealingOrchestrator', () => {
  let orchestrator: HealingOrchestrator;

  beforeEach(() => {
    orchestrator = new HealingOrchestrator();
  });

  afterEach(() => sinon.restore());

  it('should instantiate without throwing', () => {
    expect(orchestrator).to.be.instanceOf(HealingOrchestrator);
  });

  it('should try tier 1 first (native retry)', async () => {
    const nativeStub = sinon.stub(orchestrator as any, 'tryNative').resolves({ healed: true, tier: 1, element: {} });
    const result = await orchestrator.heal({ selector: '#btn', sessionId: 'sess-1', pageSource: '<xml/>' } as any);
    expect(nativeStub.calledOnce).to.be.true;
    expect(result.healed).to.be.true;
    expect(result.tier).to.equal(1);
  });

  it('should escalate to tier 2 if tier 1 fails', async () => {
    sinon.stub(orchestrator as any, 'tryNative').resolves({ healed: false });
    const fuzzyStub = sinon.stub(orchestrator as any, 'tryFuzzyXml').resolves({ healed: true, tier: 2, element: {} });
    const result = await orchestrator.heal({ selector: '#btn', sessionId: 'sess-1', pageSource: '<xml/>' } as any);
    expect(fuzzyStub.calledOnce).to.be.true;
    expect(result.tier).to.equal(2);
  });

  it('should return healed: false if all tiers fail', async () => {
    sinon.stub(orchestrator as any, 'tryNative').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryFuzzyXml').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryOcr').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryVisualAi').resolves({ healed: false });
    sinon.stub(orchestrator as any, 'tryLlm').resolves({ healed: false });
    const result = await orchestrator.heal({ selector: '#btn', sessionId: 'sess-1', pageSource: '<xml/>' } as any);
    expect(result.healed).to.be.false;
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

```bash
pnpm test -- --grep "HealingOrchestrator"
```

Expected: FAIL — `Cannot find module '../../src/healing/HealingOrchestrator'`

- [ ] **Step 4: Port all 6 healing files**

Port each file as-is from the source directory. Adjust import paths to use relative `@xenon/core` structure (no `typedi` Container if not needed — use constructor injection instead for testability):

```bash
# Files to port (read each, adjust imports, save to packages/core/src/healing/):
# Source dir: /Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/
#
# HealingOrchestrator.ts       → packages/core/src/healing/HealingOrchestrator.ts
# FuzzyXmlHealingProvider.ts   → packages/core/src/healing/FuzzyXmlHealingProvider.ts
# OcrHealingProvider.ts        → packages/core/src/healing/OcrHealingProvider.ts
# VisualAiHealingProvider.ts   → packages/core/src/healing/VisualAiHealingProvider.ts
# LlmHealingProvider.ts        → packages/core/src/healing/LlmHealingProvider.ts
# HealEtalonService.ts         → packages/core/src/healing/HealEtalonService.ts
```

Import adjustment rule: Replace any `typedi` `Container.get()` calls with constructor parameters so classes are testable without DI container.

- [ ] **Step 5: Run test to verify it passes**

```bash
pnpm test -- --grep "HealingOrchestrator"
```

Expected: PASS — 4 passing

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/healing/ packages/core/test/healing/
git commit -m "feat(core): port 5-tier HealingOrchestrator with constructor injection for testability"
```

---

## Task 10: Prisma schema + DB client

**Files:**
- Create: `packages/core/prisma/schema.prisma`
- Create: `packages/core/src/db/index.ts`

- [ ] **Step 1: Create `packages/core/prisma/schema.prisma`**

```prisma
// packages/core/prisma/schema.prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = env("XENON_DB_PROVIDER")  // "postgresql" | "sqlite"
  url      = env("DATABASE_URL")
}

// ─── Hub Models ───────────────────────────────────────────────

model Node {
  id            String    @id @default(uuid())
  host          String    @unique
  port          Int       @default(4724)
  status        String    @default("ONLINE")   // NodeStatus enum
  lastHeartbeat DateTime  @default(now())
  connectedAt   DateTime  @default(now())
  devices       Device[]
  sessions      Session[]
}

model Device {
  id         String    @id @default(uuid())
  udid       String
  nodeId     String
  node       Node      @relation(fields: [nodeId], references: [id], onDelete: Cascade)
  platform   String                               // Platform enum: ANDROID | IOS
  version    String
  name       String
  status     String    @default("FREE")           // DeviceStatus enum
  lastUsedAt DateTime?
  sessions   Session[]

  @@unique([udid, nodeId])
  @@index([platform, status])
  @@index([nodeId, status])
}

model Session {
  id           String    @id @default(uuid())
  nodeId       String
  deviceId     String
  node         Node      @relation(fields: [nodeId], references: [id])
  device       Device    @relation(fields: [deviceId], references: [id])
  status       String    @default("PENDING")      // SessionStatus enum
  capabilities Json
  appiumUrl    String?
  failReason   String?
  createdAt    DateTime  @default(now())
  startedAt    DateTime?
  endedAt      DateTime?

  @@index([status, createdAt])
  @@index([nodeId, status])
}

model PendingSession {
  id           String   @id @default(uuid())
  capabilities Json
  priority     Int      @default(0)
  createdAt    DateTime @default(now())
  timeoutAt    DateTime

  @@index([createdAt, priority])
}

// ─── Node-local Models (SQLite only on Node) ──────────────────

model CommandLog {
  id        String   @id @default(uuid())
  sessionId String
  command   String
  args      Json?
  response  Json?
  duration  Int
  healed    Boolean  @default(false)
  healTier  Int?
  createdAt DateTime @default(now())

  @@index([sessionId, createdAt])
}
```

- [ ] **Step 2: Create `packages/core/src/db/index.ts`**

```typescript
import { PrismaClient } from '@prisma/client';

let client: PrismaClient | null = null;

export function getDbClient(): PrismaClient {
  if (!client) {
    client = new PrismaClient({
      log: process.env.XENON_DB_LOG === 'true'
        ? ['query', 'info', 'warn', 'error']
        : ['warn', 'error'],
    });
  }
  return client;
}

export async function disconnectDb(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = null;
  }
}
```

- [ ] **Step 3: Generate Prisma client**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
# Set SQLite for local dev
export XENON_DB_PROVIDER=sqlite
export DATABASE_URL="file:./dev.db"
npx prisma generate --schema=./prisma/schema.prisma
```

Expected: `Generated Prisma Client` message. `src/generated/` or `node_modules/@prisma/client` populated.

- [ ] **Step 4: Run migration for local dev**

```bash
npx prisma migrate dev --name init --schema=./prisma/schema.prisma
```

Expected: `dev.db` created, migration applied.

- [ ] **Step 5: Build to verify**

```bash
pnpm run build
```

Expected: Compiles cleanly.

- [ ] **Step 6: Commit**

```bash
git add packages/core/prisma/ packages/core/src/db/
git commit -m "feat(core): add Hub+Node Prisma schema with indexes and DB client singleton"
```

---

## Task 11: Barrel exports + full build verification

**Files:**
- Modify: `packages/core/src/index.ts`

- [ ] **Step 1: Update `packages/core/src/index.ts`**

```typescript
// Events
export * from './events';

// Enums
export * from './enums';

// Interfaces
export type { IDevice }        from './interfaces/IDevice';
export type { ISession }       from './interfaces/ISession';
export type { INode }          from './interfaces/INode';
export type { IDeviceManager } from './interfaces/IDeviceManager';

// Healing types
export { HealingTier }                        from './healing/types';
export type { HealedElement, HealingContext, HealingProvider } from './healing/types';

// Logger
export { createLogger, redactSecrets } from './logger';

// Process management
export { ProcessRegistry } from './process/ProcessRegistry';

// Device managers
export { AndroidDeviceManager, withDeviceTimeout } from './device-managers/AndroidDeviceManager';
export { IOSDeviceManager }                        from './device-managers/IOSDeviceManager';
export { DeviceLockManager }                       from './device-managers/DeviceLockManager';

// Healing
export { HealingOrchestrator }        from './healing/HealingOrchestrator';
export { ResilioTreeHealingProvider } from './healing/ResilioTreeHealingProvider';
export { HealedLocatorGenerator }     from './healing/HealedLocatorGenerator';
export { FuzzyXmlHealingProvider }    from './healing/FuzzyXmlHealingProvider';
export { OcrHealingProvider }         from './healing/OcrHealingProvider';
export { VisualAiHealingProvider }    from './healing/VisualAiHealingProvider';
export { LlmHealingProvider }         from './healing/LlmHealingProvider';
export { HealEtalonService }          from './healing/HealEtalonService';

// DI
export { SimpleContainer } from './di/Container';

// Database
export { getDbClient, disconnectDb } from './db';
```

- [ ] **Step 2: Run all tests**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test
```

Expected: All tests pass. No failures.

- [ ] **Step 3: Full build**

```bash
pnpm run build
```

Expected: `dist/` populated. `dist/index.d.ts` exports all public API. No TypeScript errors.

- [ ] **Step 4: Final commit**

```bash
git add packages/core/src/index.ts
git commit -m "feat(core): complete @xenon/core barrel exports — package ready for consumption by hub and node"
```

---

## Task 12: Healing type definitions

Port the healing type system from the existing plugin. These types define the contract that all healing providers implement and are used throughout the HealingOrchestrator.

**Files:**
- Create: `packages/core/src/healing/types.ts`
- Create: `packages/core/test/healing/types.spec.ts`

Reference source: `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/types.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/healing/types.spec.ts
import { expect } from 'chai';
import {
  HealingTier,
  HealedElement,
  HealingContext,
  HealingProvider,
} from '../../src/healing/types';

describe('Healing Types', () => {
  describe('HealingTier enum', () => {
    it('should define TIER_1_RECOVERY as 0', () => {
      expect(HealingTier.TIER_1_RECOVERY).to.equal(0);
    });

    it('should define TIER_1_NATIVE as 1', () => {
      expect(HealingTier.TIER_1_NATIVE).to.equal(1);
    });

    it('should define TIER_2_FUZZY_XML as 2', () => {
      expect(HealingTier.TIER_2_FUZZY_XML).to.equal(2);
    });

    it('should define TIER_3_LOCAL_OCR as 3', () => {
      expect(HealingTier.TIER_3_LOCAL_OCR).to.equal(3);
    });

    it('should define TIER_4_VISUAL_AI as 4', () => {
      expect(HealingTier.TIER_4_VISUAL_AI).to.equal(4);
    });

    it('should define TIER_5_LLM_REASONING as 5', () => {
      expect(HealingTier.TIER_5_LLM_REASONING).to.equal(5);
    });

    it('should have exactly 6 tiers', () => {
      const numericKeys = Object.keys(HealingTier).filter((k) => !isNaN(Number(k)));
      expect(numericKeys).to.have.length(6);
    });
  });

  describe('HealedElement shape', () => {
    it('should accept a valid HealedElement with all fields', () => {
      const element: HealedElement = {
        id: 'elem-123',
        tier: HealingTier.TIER_2_FUZZY_XML,
        confidence: 0.85,
        originalSelector: '//button[@id="submit"]',
        recommendedSelector: '//button[@text="Submit"]',
        candidateSelectors: ['//button[@text="Submit"]', '//*[@content-desc="Submit"]'],
        message: 'Healed via fuzzy XML matching',
        rect: { x: 100, y: 200, width: 50, height: 30 },
        node: { tag: 'button' },
      };
      expect(element.id).to.equal('elem-123');
      expect(element.tier).to.equal(HealingTier.TIER_2_FUZZY_XML);
      expect(element.confidence).to.equal(0.85);
      expect(element.candidateSelectors).to.have.length(2);
      expect(element.rect).to.deep.equal({ x: 100, y: 200, width: 50, height: 30 });
    });

    it('should accept a minimal HealedElement without optional fields', () => {
      const element: HealedElement = {
        id: 'elem-456',
        tier: HealingTier.TIER_1_NATIVE,
        confidence: 1.0,
        originalSelector: '#btn',
        recommendedSelector: '#btn',
      };
      expect(element.candidateSelectors).to.be.undefined;
      expect(element.message).to.be.undefined;
      expect(element.rect).to.be.undefined;
      expect(element.node).to.be.undefined;
    });
  });

  describe('HealingContext shape', () => {
    it('should accept a valid HealingContext', () => {
      const context: HealingContext = {
        sessionId: 'sess-1',
        driver: { findElement: () => {} },
        strategy: 'xpath',
        selector: '//button[@id="go"]',
        pageSource: '<hierarchy><button id="go"/></hierarchy>',
        screenshotBase64: 'iVBORw0KGgo=',
      };
      expect(context.sessionId).to.equal('sess-1');
      expect(context.strategy).to.equal('xpath');
      expect(context.pageSource).to.be.a('string');
    });

    it('should accept a minimal HealingContext without optional fields', () => {
      const context: HealingContext = {
        sessionId: 'sess-2',
        driver: {},
        strategy: 'id',
        selector: 'login_btn',
      };
      expect(context.pageSource).to.be.undefined;
      expect(context.screenshotBase64).to.be.undefined;
    });
  });

  describe('HealingProvider interface', () => {
    it('should accept a class implementing HealingProvider', async () => {
      const provider: HealingProvider = {
        name: 'TestProvider',
        tier: HealingTier.TIER_1_NATIVE,
        heal: async (_ctx: HealingContext) => null,
      };
      expect(provider.name).to.equal('TestProvider');
      expect(provider.tier).to.equal(HealingTier.TIER_1_NATIVE);
      const result = await provider.heal({
        sessionId: 's1',
        driver: {},
        strategy: 'xpath',
        selector: '//x',
      });
      expect(result).to.be.null;
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "Healing Types"
```

Expected: FAIL — `Cannot find module '../../src/healing/types'`

- [ ] **Step 3: Create `packages/core/src/healing/types.ts`**

Port directly from `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/types.ts`:

```typescript
export enum HealingTier {
  TIER_1_RECOVERY = 0,
  TIER_1_NATIVE = 1,
  TIER_2_FUZZY_XML = 2,
  TIER_3_LOCAL_OCR = 3,
  TIER_4_VISUAL_AI = 4,
  TIER_5_LLM_REASONING = 5,
}

export interface HealedElement {
  id: string;                   // W3C element object / internal ID
  tier: HealingTier;
  confidence: number;
  originalSelector: string;
  recommendedSelector: string;
  candidateSelectors?: string[];  // Multiple strategies from best to worst
  message?: string;
  rect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  node?: any;                   // Optional raw node information for learning
}

export interface HealingContext {
  sessionId: string;
  driver: any;
  strategy: string;
  selector: string;
  pageSource?: string;
  screenshotBase64?: string;
}

export interface HealingProvider {
  name: string;
  tier: HealingTier;
  heal(context: HealingContext): Promise<HealedElement | null>;
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "Healing Types"
```

Expected: PASS — 10 passing

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/healing/types.ts packages/core/test/healing/types.spec.ts
git commit -m "feat(core): add healing type definitions — HealingTier enum, HealedElement, HealingContext, HealingProvider"
```

---

## Task 13: ResilioTreeHealingProvider + HealedLocatorGenerator

Port the ResilioTree-based healing provider (Tier 0 — highest priority recovery) and the locator generator that produces candidate XPath expressions for healed DOM nodes.

**Files:**
- Create: `packages/core/src/healing/ResilioTreeHealingProvider.ts`
- Create: `packages/core/src/healing/HealedLocatorGenerator.ts`
- Create: `packages/core/test/healing/ResilioTreeHealingProvider.spec.ts`
- Create: `packages/core/test/healing/HealedLocatorGenerator.spec.ts`

Reference sources:
- `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/ResilioTreeHealingProvider.ts`
- `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/HealedLocatorGenerator.ts`

- [ ] **Step 1: Write the failing test for HealedLocatorGenerator**

```typescript
// packages/core/test/healing/HealedLocatorGenerator.spec.ts
import { expect } from 'chai';
import { HealedLocatorGenerator } from '../../src/healing/HealedLocatorGenerator';

describe('HealedLocatorGenerator', () => {
  let generator: HealedLocatorGenerator;

  beforeEach(() => {
    generator = new HealedLocatorGenerator();
  });

  it('should return empty array for node without tag', () => {
    const node = {};
    const result = generator.generate(node);
    expect(result).to.deep.equal([]);
  });

  it('should generate locator from name attribute', () => {
    const node = {
      nodeName: 'XCUIElementTypeButton',
      attributes: [{ name: 'name', value: 'loginButton' }],
    };
    const result = generator.generate(node);
    expect(result).to.include("//XCUIElementTypeButton[@name='loginButton']");
    expect(result).to.include("//*[@name='loginButton']");
  });

  it('should generate locator from label attribute', () => {
    const node = {
      nodeName: 'XCUIElementTypeStaticText',
      attributes: [{ name: 'label', value: 'Welcome' }],
    };
    const result = generator.generate(node);
    expect(result).to.include("//XCUIElementTypeStaticText[@label='Welcome']");
  });

  it('should generate locator from content-desc attribute', () => {
    const node = {
      nodeName: 'android.widget.Button',
      attributes: [{ name: 'content-desc', value: 'Submit' }],
    };
    const result = generator.generate(node);
    expect(result).to.include("//*[contains(@content-desc, 'Submit')]");
  });

  it('should generate locator from resource-id attribute', () => {
    const node = {
      nodeName: 'android.widget.EditText',
      attributes: [{ name: 'resource-id', value: 'com.app:id/username' }],
    };
    const result = generator.generate(node);
    expect(result).to.include("//*[@resource-id='com.app:id/username']");
  });

  it('should generate parent-relative locator when parent has resource-id', () => {
    const parent = {
      nodeName: 'android.widget.LinearLayout',
      attributes: [{ name: 'resource-id', value: 'com.app:id/form' }],
    };
    const node = {
      nodeName: 'android.widget.Button',
      attributes: [],
      parentNode: parent,
    };
    const result = generator.generate(node);
    expect(result).to.include("//*[@resource-id='com.app:id/form']//android.widget.Button");
  });

  it('should generate absolute XPath as fallback', () => {
    const node = {
      nodeName: 'android.widget.Button',
      nodeType: 1,
      attributes: [],
      previousSibling: null,
      parentNode: null,
    };
    const result = generator.generate(node);
    // The last candidate should be an absolute XPath
    const absoluteXpath = result[result.length - 1];
    expect(absoluteXpath).to.match(/^\//);
  });

  it('should return unique candidates only', () => {
    const node = {
      nodeName: 'XCUIElementTypeButton',
      attributes: [
        { name: 'name', value: 'go' },
        { name: 'accessibility-id', value: 'go' },
      ],
    };
    const result = generator.generate(node);
    const uniqueSet = new Set(result);
    expect(result.length).to.equal(uniqueSet.size);
  });

  it('should handle ResilioTree node format with attrs object', () => {
    const node = {
      tag: 'android.widget.TextView',
      attrs: { 'resource-id': 'com.app:id/title', 'text': 'Hello' },
    };
    const result = generator.generate(node);
    expect(result).to.include("//*[@resource-id='com.app:id/title']");
    expect(result).to.include("//android.widget.TextView[@text='Hello']");
  });
});
```

- [ ] **Step 2: Write the failing test for ResilioTreeHealingProvider**

```typescript
// packages/core/test/healing/ResilioTreeHealingProvider.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { ResilioTreeHealingProvider } from '../../src/healing/ResilioTreeHealingProvider';
import { HealedLocatorGenerator } from '../../src/healing/HealedLocatorGenerator';
import { HealingTier } from '../../src/healing/types';
import type { HealingContext } from '../../src/healing/types';

describe('ResilioTreeHealingProvider', () => {
  let provider: ResilioTreeHealingProvider;
  let mockEtalonService: any;
  let mockGenerator: HealedLocatorGenerator;

  beforeEach(() => {
    mockEtalonService = {
      getSignature: sinon.stub(),
    };
    mockGenerator = new HealedLocatorGenerator();
    provider = new ResilioTreeHealingProvider(mockEtalonService, mockGenerator);
  });

  afterEach(() => sinon.restore());

  it('should have name "ResilioTree Provider"', () => {
    expect(provider.name).to.equal('ResilioTree Provider');
  });

  it('should be TIER_1_RECOVERY', () => {
    expect(provider.tier).to.equal(HealingTier.TIER_1_RECOVERY);
  });

  it('should return null when pageSource is not available', async () => {
    const context: HealingContext = {
      sessionId: 'sess-1',
      driver: {},
      strategy: 'xpath',
      selector: '//button',
    };
    const result = await provider.heal(context);
    expect(result).to.be.null;
  });

  it('should return null when no signature is found for the selector', async () => {
    mockEtalonService.getSignature.resolves(null);
    const context: HealingContext = {
      sessionId: 'sess-1',
      driver: {},
      strategy: 'xpath',
      selector: '//button[@id="missing"]',
      pageSource: '<hierarchy><button/></hierarchy>',
    };
    const result = await provider.heal(context);
    expect(result).to.be.null;
    expect(mockEtalonService.getSignature.calledOnceWith('//button[@id="missing"]')).to.be.true;
  });

  it('should return null when signature has no path', async () => {
    mockEtalonService.getSignature.resolves({ id: '1' });
    const context: HealingContext = {
      sessionId: 'sess-1',
      driver: {},
      strategy: 'xpath',
      selector: '//button',
      pageSource: '<hierarchy><button/></hierarchy>',
    };
    const result = await provider.heal(context);
    expect(result).to.be.null;
  });

  it('should return null when ResilioTree throws an error', async () => {
    mockEtalonService.getSignature.rejects(new Error('ResilioTree parse error'));
    const context: HealingContext = {
      sessionId: 'sess-1',
      driver: {},
      strategy: 'xpath',
      selector: '//button',
      pageSource: '<hierarchy><button/></hierarchy>',
    };
    const result = await provider.heal(context);
    expect(result).to.be.null;
  });
});
```

- [ ] **Step 3: Run tests to verify they fail**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "HealedLocatorGenerator|ResilioTreeHealingProvider"
```

Expected: FAIL — `Cannot find module '../../src/healing/HealedLocatorGenerator'`

- [ ] **Step 4: Create `packages/core/src/healing/HealedLocatorGenerator.ts`**

Port from `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/HealedLocatorGenerator.ts`. Remove the `@Service()` decorator and `typedi` import:

```typescript
import { createLogger } from '../logger';

const logger = createLogger('LocatorGenerator');

export class HealedLocatorGenerator {
  /**
   * Generates a set of candidate locators for a healed node, ranked by stability.
   */
  public generate(node: any): string[] {
    const candidates: string[] = [];
    const tagName = node.nodeName || node.tag;

    if (!tagName) return [];

    const attrs: Record<string, string> = {};
    if (node.attributes) {
      for (let i = 0; i < node.attributes.length; i++) {
        const attr = node.attributes[i];
        attrs[attr.name.toLowerCase()] = attr.value;
      }
    } else if (node.attrs) {
      // Handle ResilioTree node format if different
      Object.assign(attrs, node.attrs);
    }

    // 1. Name attribute (maps to accessibilityIdentifier on iOS — THE most reliable iOS locator)
    if (attrs['name']) {
      candidates.push(`//${tagName}[@name='${attrs['name']}']`);
      candidates.push(`//*[@name='${attrs['name']}']`);
    }

    // 2. Label attribute (maps to accessibilityLabel on iOS — stable and user-visible)
    if (attrs['label']) {
      candidates.push(`//${tagName}[@label='${attrs['label']}']`);
      candidates.push(`//*[@label='${attrs['label']}']`);
    }

    // 3. Content-Desc (Very stable in Android)
    if (attrs['content-desc']) {
      candidates.push(`//*[contains(@content-desc, '${attrs['content-desc']}')]`);
      candidates.push(`//${tagName}[@content-desc='${attrs['content-desc']}']`);
    }

    // 4. Resource-ID (Stable in Android)
    if (attrs['resource-id']) {
      candidates.push(`//*[@resource-id='${attrs['resource-id']}']`);
    }

    // 5. Value attribute (iOS form elements)
    if (attrs['value'] && attrs['value'].length > 1 && attrs['value'].length < 80) {
      candidates.push(`//${tagName}[@value='${attrs['value']}']`);
    }

    // 6. Text content — NOTE: @text does NOT work in WDA/XCUITest XPath!
    // Use it only as a contains() match for Android, never as a primary iOS locator.
    const textValue = attrs['text'];
    if (textValue && textValue.length > 2 && textValue.length < 50) {
      // For Android only — iOS should be handled by @name and @label above
      candidates.push(`//${tagName}[@text='${textValue}']`);
      candidates.push(`//*[contains(@text, '${textValue}')]`);
    }

    // 7. Accessibility ID (used in Appium, may differ from @name)
    if (attrs['accessibility-id']) {
      candidates.push(`//${tagName}[@accessibility-id='${attrs['accessibility-id']}']`);
      candidates.push(`//*[@accessibility-id='${attrs['accessibility-id']}']`);
    }

    // 8. Parent-Relative
    const parent = node.parentNode || node.parent;
    if (parent) {
      const parentTag = parent.nodeName || parent.tag;
      const parentResourceId =
        (parent.attributes && this.getAttr(parent, 'resource-id')) ||
        (parent.attrs && parent.attrs['resource-id']);
      const parentName =
        (parent.attributes && this.getAttr(parent, 'name')) ||
        (parent.attrs && parent.attrs['name']);

      if (parentResourceId) {
        candidates.push(`//*[@resource-id='${parentResourceId}']//${tagName}`);
      } else if (parentName && parentName.length < 80) {
        candidates.push(`//*[@name='${parentName}']//${tagName}`);
      } else if (parentTag && parentTag !== 'HTML' && parentTag !== 'BODY') {
        candidates.push(`//${parentTag}//${tagName}`);
      }
    }

    // 9. Absolute XPath (Fallback)
    candidates.push(this.generateAbsoluteXpath(node));

    // Return unique non-empty candidates
    return [...new Set(candidates)].filter(Boolean);
  }

  private getAttr(node: any, name: string): string | null {
    if (!node.attributes) return null;
    for (let i = 0; i < node.attributes.length; i++) {
      if (node.attributes[i].name.toLowerCase() === name) return node.attributes[i].value;
    }
    return null;
  }

  private generateAbsoluteXpath(node: any): string {
    const parts: string[] = [];
    let current: any = node;
    while (current && current.nodeType === 1) {
      let index = 0;
      let sibling = current.previousSibling;
      while (sibling) {
        if (sibling.nodeType === 1 && sibling.nodeName === current.nodeName) {
          index++;
        }
        sibling = sibling.previousSibling;
      }
      const tag = current.nodeName || current.tag;
      // Skip wrapper tags for cleaner XPath
      if (tag.toLowerCase() !== 'html' && tag.toLowerCase() !== 'body') {
        const pathIndex = index > 0 ? `[${index + 1}]` : '';
        parts.unshift(`${tag}${pathIndex}`);
      }
      current = current.parentNode || current.parent;
    }
    return `/${parts.join('/')}`;
  }
}
```

- [ ] **Step 5: Create `packages/core/src/healing/ResilioTreeHealingProvider.ts`**

Port from `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/services/healing/ResilioTreeHealingProvider.ts`. Replace `Container.get()` with constructor injection:

```typescript
import { HealingProvider, HealingTier, HealedElement, HealingContext } from './types';
const {
  Path,
  PathFinder,
  JSDOMParser,
  LCSPathDistance,
  HeuristicNodeDistance,
} = require('resiliotree');
import { createLogger } from '../logger';
import { HealEtalonService } from './HealEtalonService';
import { HealedLocatorGenerator } from './HealedLocatorGenerator';

export class ResilioTreeHealingProvider implements HealingProvider {
  name = 'ResilioTree Provider';
  tier = HealingTier.TIER_1_RECOVERY; // High priority robust recovery
  private logger = createLogger('ResilioTreeHealing');

  constructor(
    private etalonService: HealEtalonService,
    private generator: HealedLocatorGenerator,
  ) {}

  async heal(context: HealingContext): Promise<HealedElement | null> {
    if (!context.pageSource) {
      this.logger.debug('No page source available for ResilioTree healing');
      return null;
    }

    try {
      const signature = await this.etalonService.getSignature(context.selector);
      if (!signature || !signature.path) {
        this.logger.debug(`No ResilioTree path found for selector: ${context.selector}`);
        return null;
      }

      this.logger.info(`Attempting robust ResilioTree recovery for: ${context.selector}`);

      // 1. Parse current page source into ResilioTree model
      const parser = new JSDOMParser();
      const targetRoot = parser.parse(context.pageSource);

      // 2. Revive the saved path from JSON
      const savedPath = Path.fromJSON(signature.path);

      // 3. Find the nearest node using ResilioTree's PathFinder
      const pathDistance = new LCSPathDistance();
      const nodeDistance = new HeuristicNodeDistance();
      const pathFinder = new PathFinder(pathDistance, nodeDistance);
      const nearestNode = pathFinder.findNearest(savedPath, targetRoot);

      if (nearestNode) {
        const candidateLocators = this.generator.generate(nearestNode);
        const recommendedXpath = candidateLocators[0] || this.generateXpath(nearestNode);
        this.logger.info(`ResilioTree suggested recovery XPath: ${recommendedXpath}`);

        try {
          const healedElement = await context.driver.findElement('xpath', recommendedXpath);
          if (healedElement) {
            return {
              id: healedElement.ELEMENT || healedElement['element-6066-11e4-a52e-4f735466cecf'],
              originalSelector: context.selector,
              recommendedSelector: recommendedXpath,
              candidateSelectors: candidateLocators,
              confidence: 0.9, // ResilioTree path matching is high confidence
              tier: this.tier,
              node: nearestNode,
              message: `Recovered via ResilioTree path matching. New XPath: ${recommendedXpath}`,
            };
          }
        } catch (e) {
          this.logger.debug(
            `Driver failed to find element suggested by ResilioTree: ${recommendedXpath}`,
          );
        }
      }
    } catch (err: any) {
      this.logger.error(`Error during ResilioTree healing: ${err.message}`);
    }

    return null;
  }

  /**
   * Generates an absolute XPath for a ResilioTree Node
   */
  private generateXpath(node: any): string {
    const parts: string[] = [];
    let curr: any = node;
    while (curr) {
      const tag = curr.tag.toLowerCase();
      // Skip JSDOM added wrapper tags for mobile compatibility
      if (tag !== 'html' && tag !== 'body') {
        const index = curr.index + 1; // XPath is 1-based
        parts.unshift(`${curr.tag}[${index}]`);
      }
      curr = curr.parent;
    }
    return `/${parts.join('/')}`;
  }
}
```

- [ ] **Step 6: Run tests to verify they pass**

```bash
pnpm test -- --grep "HealedLocatorGenerator|ResilioTreeHealingProvider"
```

Expected: PASS — 14 passing (9 for HealedLocatorGenerator + 5 for ResilioTreeHealingProvider)

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/healing/ResilioTreeHealingProvider.ts \
        packages/core/src/healing/HealedLocatorGenerator.ts \
        packages/core/test/healing/ResilioTreeHealingProvider.spec.ts \
        packages/core/test/healing/HealedLocatorGenerator.spec.ts
git commit -m "feat(core): port ResilioTreeHealingProvider and HealedLocatorGenerator with constructor injection"
```

---

## Task 14: DeviceLockManager

Port the mutual exclusion utility for device access. Used by stream services and device managers to prevent concurrent operations on the same physical device. Wraps `async-lock` with a device-UDID-based key.

**Files:**
- Create: `packages/core/src/device-managers/DeviceLockManager.ts`
- Create: `packages/core/test/device-managers/DeviceLockManager.spec.ts`

Reference source: `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/android/DeviceLockManager.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/device-managers/DeviceLockManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { DeviceLockManager } from '../../src/device-managers/DeviceLockManager';

describe('DeviceLockManager', () => {
  let lockManager: DeviceLockManager;

  beforeEach(() => {
    lockManager = new DeviceLockManager();
  });

  it('should instantiate without throwing', () => {
    expect(lockManager).to.be.instanceOf(DeviceLockManager);
  });

  it('should not be locked for an unknown udid', () => {
    expect(lockManager.isLocked('unknown-device')).to.be.false;
  });

  it('should acquire lock and execute the function', async () => {
    const fn = sinon.stub().resolves('result-value');
    const result = await lockManager.acquire('emulator-5554', fn);
    expect(fn.calledOnce).to.be.true;
    expect(result).to.equal('result-value');
  });

  it('should report locked status while function is executing', async () => {
    let wasLockedDuringExec = false;
    await lockManager.acquire('device-1', async () => {
      wasLockedDuringExec = lockManager.isLocked('device-1');
    });
    expect(wasLockedDuringExec).to.be.true;
  });

  it('should release lock after function completes', async () => {
    await lockManager.acquire('device-2', async () => 'done');
    expect(lockManager.isLocked('device-2')).to.be.false;
  });

  it('should serialize concurrent calls for the same udid', async () => {
    const order: number[] = [];
    const p1 = lockManager.acquire('device-3', async () => {
      await new Promise((r) => setTimeout(r, 50));
      order.push(1);
    });
    const p2 = lockManager.acquire('device-3', async () => {
      order.push(2);
    });
    await Promise.all([p1, p2]);
    expect(order).to.deep.equal([1, 2]);
  });

  it('should allow parallel execution for different udids', async () => {
    const order: string[] = [];
    const p1 = lockManager.acquire('device-A', async () => {
      await new Promise((r) => setTimeout(r, 30));
      order.push('A');
    });
    const p2 = lockManager.acquire('device-B', async () => {
      order.push('B');
    });
    await Promise.all([p1, p2]);
    // B should finish first since it has no delay and runs in parallel
    expect(order[0]).to.equal('B');
    expect(order[1]).to.equal('A');
  });

  it('should propagate errors from the locked function', async () => {
    try {
      await lockManager.acquire('device-err', async () => {
        throw new Error('device crashed');
      });
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.equal('device crashed');
    }
    // Lock should be released even after error
    expect(lockManager.isLocked('device-err')).to.be.false;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "DeviceLockManager"
```

Expected: FAIL — `Cannot find module '../../src/device-managers/DeviceLockManager'`

- [ ] **Step 3: Create `packages/core/src/device-managers/DeviceLockManager.ts`**

Port from `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/device-managers/android/DeviceLockManager.ts`. Remove `@Service()` decorator and `typedi` imports. Do not export a singleton via `Container.get()`:

```typescript
import AsyncLock from 'async-lock';

export class DeviceLockManager {
  private lock: AsyncLock;

  constructor() {
    this.lock = new AsyncLock();
  }

  /**
   * Acquires an exclusive lock on the given device UDID, then executes `fn`.
   * Concurrent calls with the same UDID are serialized.
   * Calls with different UDIDs run in parallel.
   */
  public async acquire<T>(udid: string, fn: () => Promise<T>): Promise<T> {
    return await this.lock.acquire(udid, fn);
  }

  /**
   * Returns true if a lock is currently held for the given device UDID.
   */
  public isLocked(udid: string): boolean {
    return this.lock.isBusy(udid);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "DeviceLockManager"
```

Expected: PASS — 7 passing

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/device-managers/DeviceLockManager.ts \
        packages/core/test/device-managers/DeviceLockManager.spec.ts
git commit -m "feat(core): port DeviceLockManager for mutual exclusion on device access"
```

---

## Task 15: IDeviceManager interface

Port the full IDeviceManager interface from the existing plugin. This is the contract that AndroidDeviceManager and IOSDeviceManager implement, defining all device management operations (discovery, interaction, health checks, shell execution).

**Files:**
- Create: `packages/core/src/interfaces/IDeviceManager.ts`
- Create: `packages/core/test/interfaces/IDeviceManager.spec.ts`

Reference source: `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/interfaces/IDeviceManager.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/interfaces/IDeviceManager.spec.ts
import { expect } from 'chai';
import type { IDeviceManager } from '../../src/interfaces/IDeviceManager';
import type { IDevice } from '../../src/interfaces/IDevice';

describe('IDeviceManager interface', () => {
  it('should be implementable with the required getDevices method', () => {
    const manager: IDeviceManager = {
      getDevices: async (_deviceTypes, _existingDeviceDetails) => [],
    };
    expect(manager.getDevices).to.be.a('function');
  });

  it('should accept all optional interaction methods', () => {
    const manager: IDeviceManager = {
      getDevices: async () => [],
      tap: async (_udid: string, _x: number, _y: number) => {},
      swipe: async (_udid, _x, _y, _endX, _endY, _duration) => {},
      typeText: async (_udid, _text) => {},
      pressKey: async (_udid, _keyCode) => {},
      installApp: async (_udid, _appPath) => {},
      uninstallApp: async (_udid, _bundleId) => {},
      getScreenshot: async (_udid) => 'base64data',
      getClipboard: async (_udid) => 'clipboard',
      setClipboard: async (_udid, _content) => {},
      touchAndHold: async (_udid, _x, _y, _duration) => {},
      lock: async (_udid) => {},
      unlock: async (_udid) => {},
      listApps: async (_udid) => ['com.app1', 'com.app2'],
      getLogs: async (_udid) => 'log output',
      executeShell: async (_udid, _command) => 'shell output',
      getPageSource: async (_udid) => '<hierarchy/>',
    };
    expect(manager.tap).to.be.a('function');
    expect(manager.swipe).to.be.a('function');
    expect(manager.typeText).to.be.a('function');
    expect(manager.pressKey).to.be.a('function');
    expect(manager.installApp).to.be.a('function');
    expect(manager.uninstallApp).to.be.a('function');
    expect(manager.getScreenshot).to.be.a('function');
    expect(manager.getClipboard).to.be.a('function');
    expect(manager.setClipboard).to.be.a('function');
    expect(manager.touchAndHold).to.be.a('function');
    expect(manager.lock).to.be.a('function');
    expect(manager.unlock).to.be.a('function');
    expect(manager.listApps).to.be.a('function');
    expect(manager.getLogs).to.be.a('function');
    expect(manager.executeShell).to.be.a('function');
    expect(manager.getPageSource).to.be.a('function');
  });

  it('should accept health check methods', () => {
    const manager: IDeviceManager = {
      getDevices: async () => [],
      getAdditionalDeviceInfo: async (_device) => ({}),
      checkHealth: async (_device) => ({ healthStatus: 'healthy' }),
      recoverHealth: async (_device) => true,
      readyForSession: async (_device) => true,
    };
    expect(manager.getAdditionalDeviceInfo).to.be.a('function');
    expect(manager.checkHealth).to.be.a('function');
    expect(manager.recoverHealth).to.be.a('function');
    expect(manager.readyForSession).to.be.a('function');
  });

  it('should work with only the required getDevices method (all others optional)', () => {
    const minimalManager: IDeviceManager = {
      getDevices: async () => [],
    };
    expect(minimalManager.tap).to.be.undefined;
    expect(minimalManager.swipe).to.be.undefined;
    expect(minimalManager.getScreenshot).to.be.undefined;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "IDeviceManager interface"
```

Expected: FAIL — `Cannot find module '../../src/interfaces/IDeviceManager'`

- [ ] **Step 3: Create `packages/core/src/interfaces/IDeviceManager.ts`**

Port from `/Users/rabindrabiswal/Workspace/XAenon/xenon/src/interfaces/IDeviceManager.ts`. Adjust the import path for `IDevice` and `DeviceTypeToInclude`:

```typescript
import { IDevice } from './IDevice';

export type DeviceTypeToInclude = 'both' | 'real' | 'simulated';

export interface IDeviceManager {
  // ─── Discovery (REQUIRED) ──────────────────────────────────
  getDevices(
    deviceTypes: {
      androidDeviceType: DeviceTypeToInclude;
      iosDeviceType: DeviceTypeToInclude;
    },
    existingDeviceDetails: Array<IDevice>,
  ): Promise<IDevice[]>;

  // ─── Touch Interactions ────────────────────────────────────
  tap?(udid: string, x: number, y: number): Promise<void>;
  swipe?(
    udid: string,
    x: number,
    y: number,
    endX: number,
    endY: number,
    duration: number,
  ): Promise<void>;
  typeText?(udid: string, text: string): Promise<void>;
  pressKey?(udid: string, keyCode: string | number): Promise<void>;
  touchAndHold?(udid: string, x: number, y: number, duration: number): Promise<void>;

  // ─── App Management ────────────────────────────────────────
  installApp?(udid: string, appPath: string): Promise<void>;
  uninstallApp?(udid: string, bundleId: string): Promise<void>;
  listApps?(udid: string): Promise<string[]>;

  // ─── Device State ──────────────────────────────────────────
  getScreenshot?(udid: string): Promise<string>;
  getClipboard?(udid: string): Promise<string>;
  setClipboard?(udid: string, content: string): Promise<void>;
  lock?(udid: string): Promise<void>;
  unlock?(udid: string): Promise<void>;
  getLogs?(udid: string): Promise<string>;
  getPageSource?(udid: string): Promise<string>;
  executeShell?(udid: string, command: string): Promise<string>;

  // ─── Health ────────────────────────────────────────────────
  getAdditionalDeviceInfo?(device: IDevice): Promise<Partial<IDevice>>;
  checkHealth?(device: IDevice): Promise<Partial<IDevice>>;
  recoverHealth?(device: IDevice): Promise<boolean>;
  readyForSession?(device: IDevice): Promise<boolean>;
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "IDeviceManager interface"
```

Expected: PASS — 4 passing

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/interfaces/IDeviceManager.ts \
        packages/core/test/interfaces/IDeviceManager.spec.ts
git commit -m "feat(core): port IDeviceManager interface — full 20+ method contract for device managers"
```

---

## Task 16: TypeDI migration strategy — lightweight DI container

The existing plugin uses TypeDI (`@Service()`, `Container.get()`) throughout. The `@xenon/core` package replaces this with a simple container helper that supports constructor injection and is testable without decorators.

**Files:**
- Create: `packages/core/src/di/Container.ts`
- Create: `packages/core/test/di/Container.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/di/Container.spec.ts
import { expect } from 'chai';
import { SimpleContainer } from '../../src/di/Container';

class LoggerService {
  log(msg: string) { return `[LOG] ${msg}`; }
}

class DatabaseService {
  constructor(private name: string) {}
  getName() { return this.name; }
}

class UserService {
  constructor(
    public logger: LoggerService,
    public db: DatabaseService,
  ) {}
}

describe('SimpleContainer', () => {
  let container: SimpleContainer;

  beforeEach(() => {
    container = new SimpleContainer();
  });

  it('should register and resolve a singleton instance', () => {
    const logger = new LoggerService();
    container.register('logger', logger);
    const resolved = container.get<LoggerService>('logger');
    expect(resolved).to.equal(logger);
    expect(resolved.log('test')).to.equal('[LOG] test');
  });

  it('should register a factory function and resolve lazily', () => {
    let callCount = 0;
    container.registerFactory('db', () => {
      callCount++;
      return new DatabaseService('xenon');
    });
    expect(callCount).to.equal(0);
    const db = container.get<DatabaseService>('db');
    expect(db.getName()).to.equal('xenon');
    expect(callCount).to.equal(1);
    // Second call returns same instance (singleton)
    const db2 = container.get<DatabaseService>('db');
    expect(db2).to.equal(db);
    expect(callCount).to.equal(1);
  });

  it('should throw when resolving an unregistered key', () => {
    expect(() => container.get('missing')).to.throw(/not registered/);
  });

  it('should allow overriding registrations (useful for tests)', () => {
    container.register('logger', new LoggerService());
    const mockLogger = { log: () => 'mock' } as any;
    container.register('logger', mockLogger);
    expect(container.get('logger')).to.equal(mockLogger);
  });

  it('should support has() to check registration', () => {
    expect(container.has('logger')).to.be.false;
    container.register('logger', new LoggerService());
    expect(container.has('logger')).to.be.true;
  });

  it('should support reset() to clear all registrations', () => {
    container.register('logger', new LoggerService());
    container.reset();
    expect(container.has('logger')).to.be.false;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "SimpleContainer"
```

Expected: FAIL — `Cannot find module '../../src/di/Container'`

- [ ] **Step 3: Create `packages/core/src/di/Container.ts`**

```typescript
/**
 * Lightweight DI container replacing TypeDI's @Service() / Container.get() pattern.
 *
 * Migration from TypeDI:
 * - BEFORE: @Service() class Foo { ... }  →  Container.get(Foo)
 * - AFTER:  container.register('foo', new Foo(dep1, dep2))  →  container.get<Foo>('foo')
 *
 * Or use factories for lazy initialization:
 * - container.registerFactory('foo', () => new Foo(container.get('dep1')))
 *
 * For tests, simply construct classes directly with stubs — no container needed.
 * The container is only used at composition roots (hub startup, node startup).
 */
export class SimpleContainer {
  private instances: Map<string, any> = new Map();
  private factories: Map<string, () => any> = new Map();

  /**
   * Register a pre-built singleton instance.
   */
  register<T>(key: string, instance: T): void {
    this.instances.set(key, instance);
    this.factories.delete(key);
  }

  /**
   * Register a factory function. The factory is called once on first get(),
   * then the result is cached as a singleton.
   */
  registerFactory<T>(key: string, factory: () => T): void {
    this.factories.set(key, factory);
    this.instances.delete(key);
  }

  /**
   * Resolve a registered instance by key.
   * If a factory was registered, it is invoked once and the result is cached.
   * Throws if the key was never registered.
   */
  get<T>(key: string): T {
    if (this.instances.has(key)) {
      return this.instances.get(key) as T;
    }
    const factory = this.factories.get(key);
    if (factory) {
      const instance = factory();
      this.instances.set(key, instance);
      this.factories.delete(key);
      return instance as T;
    }
    throw new Error(`SimpleContainer: "${key}" is not registered. Call register() or registerFactory() first.`);
  }

  /**
   * Check if a key has been registered (either as instance or factory).
   */
  has(key: string): boolean {
    return this.instances.has(key) || this.factories.has(key);
  }

  /**
   * Clear all registrations. Useful for test teardown.
   */
  reset(): void {
    this.instances.clear();
    this.factories.clear();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "SimpleContainer"
```

Expected: PASS — 6 passing

- [ ] **Step 5: Commit**

```bash
git add packages/core/src/di/Container.ts packages/core/test/di/Container.spec.ts
git commit -m "feat(core): add SimpleContainer — lightweight DI replacing TypeDI for testability"
```

---

## Self-Review Checklist

**Spec coverage:**
- [x] Monorepo with pnpm + Turborepo — Task 1
- [x] `@xenon/core` package skeleton — Task 2
- [x] WebSocket event contracts — Task 3
- [x] Shared interfaces and enums — Task 4
- [x] ProcessRegistry (new PID tracking) — Task 5
- [x] Logger with secret redaction — Task 6
- [x] AndroidDeviceManager + per-device timeout fix — Task 7
- [x] IOSDeviceManager + process cleanup fix — Task 8
- [x] HealingOrchestrator (all 5 tiers) — Task 9
- [x] Prisma schema with all Hub+Node models and indexes — Task 10
- [x] Barrel exports (updated for Tasks 12-16) — Task 11
- [x] Healing type definitions (HealingTier, HealedElement, HealingContext, HealingProvider) — Task 12
- [x] ResilioTreeHealingProvider + HealedLocatorGenerator — Task 13
- [x] DeviceLockManager (mutual exclusion for device access) — Task 14
- [x] IDeviceManager interface (full 20+ method contract) — Task 15
- [x] TypeDI migration — SimpleContainer DI helper — Task 16

**Placeholder scan:** No TBD, TODO, or "similar to" references present.

**Type consistency:**
- `ProcessRegistry` defined in Task 5, used by `IOSDeviceManager` in Task 8 — checkmark
- `IDevice` defined in Task 4, referenced by device managers in Tasks 7-8 and IDeviceManager in Task 15 — checkmark
- `withDeviceTimeout` defined and exported in Task 7, exported in Task 11 — checkmark
- `DeviceInfo` in events (Task 3) is a plain DTO; `IDevice` in interfaces (Task 4) is the DB model — intentionally separate — checkmark
- `HealingTier` defined in Task 12, used by ResilioTreeHealingProvider in Task 13 and HealingOrchestrator in Task 9 — checkmark
- `HealedLocatorGenerator` defined in Task 13, injected into ResilioTreeHealingProvider constructor in Task 13 — checkmark
- `HealEtalonService` ported in Task 9, used by ResilioTreeHealingProvider in Task 13 — checkmark
- `DeviceLockManager` defined in Task 14, exported in Task 11 — checkmark
- `IDeviceManager` defined in Task 15, exported in Task 11 — checkmark
- `SimpleContainer` defined in Task 16, exported in Task 11 — checkmark
- `DeviceTypeToInclude` co-located with IDeviceManager in Task 15 (was in IPluginArgs in plugin) — checkmark

**Dependency versions verified against plugin `package.json`:**
- `@anthropic-ai/sdk`: `^0.72.1` (matched)
- `@google/generative-ai`: `^0.24.1` (matched)
- `zod`: `^4.3.6` (matched)
- `appium-ios-device`: `^2.7.6` (matched)
- `resiliotree`: `^1.1.3` (matched)
- `@devicefarmer/adbkit`: `^3.2.5` (matched)
- `sharp`: `^0.34.5` (matched)
- `tcp-port-used`: `^1.0.2` (matched)
- `reflect-metadata`: `^0.1.13` (matched)
- `semver`: `^7.5.4` (matched)
- `node-schedule`: `^2.1.1` (matched)
- `@xmldom/xmldom`: `^0.8.10` (matched)
- `xpath`: `^0.0.34` (matched)
- `@ffmpeg-installer/ffmpeg`: `^1.1.0` (matched)

---

## Next Plans

- **Plan 2:** `@xenon/hub` — DeviceAllocator, NodeRegistry, SessionRouter, REST API, React dashboard
- **Plan 3:** `@xenon/node` — HubClient, Appium wrapper, LocalSessionManager, StreamManager
- **Plan 4:** Auth + OpenTelemetry + Docker deployment
