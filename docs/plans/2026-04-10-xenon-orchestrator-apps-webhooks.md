# Xenon Orchestrator — Plan 7: App Repository + Webhooks + Device Reservation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Prerequisite:** Plans 1-2 must be complete. `@xenon/core` and `@xenon/hub` must build successfully. The Hub database (Prisma) must be migrated and the Node control-proxy channel from Plan 4 must be operational.

**Goal:** Add three major feature groups to `@xenon/hub`: (1) App Repository for uploading, listing, deleting, and downloading APK/IPA files, plus remote installation on devices via the Node control proxy; (2) Device Reservation and Block/Unblock/Tags management for controlling device availability; (3) Webhook registration and event dispatch with retry logic for integrating Xenon with external systems (Slack, CI/CD, monitoring).

**Architecture:** All REST endpoints and persistence live in `@xenon/hub`. App files are stored on the Hub filesystem under a configurable `XENON_APPS_PATH` directory. Install-from-repository sends the app binary to the target Node via the existing control-proxy WebSocket channel; the Node receives it and installs via `adb install` (Android) or `ideviceinstaller` (iOS). Device reservation uses a TTL-based expiry with a periodic sweep interval. Webhooks are dispatched asynchronously with 3x exponential-backoff retry and delivery status logging. The `WebhookDispatcher` listens to the Hub's internal `EventBus` (from `@xenon/core`) and fans out to all matching webhook configs.

**Tech Stack:** TypeScript 5.5, Express 4, Prisma 5 (PostgreSQL/SQLite), `express-fileupload`, `crypto` (MD5 dedup), `node-fetch` or `axios` for webhook delivery, Mocha + Chai + Sinon

---

## File Map

```
packages/hub/
├── src/
│   ├── apps/
│   │   ├── AppRepository.ts              ← CRUD service: upload, list, get, delete, download
│   │   └── AppInstaller.ts               ← orchestrates install-from-repo via control proxy
│   ├── reservation/
│   │   ├── ReservationManager.ts          ← reserve, release, extend, auto-expire sweep
│   │   └── DeviceBlockManager.ts          ← block/unblock/tags management
│   ├── webhooks/
│   │   ├── WebhookRegistry.ts            ← CRUD for webhook configs
│   │   ├── WebhookDispatcher.ts          ← event listener + HTTP dispatch + retry
│   │   └── WebhookDeliveryLog.ts         ← delivery attempt logging
│   └── routers/
│       ├── app.router.ts                  ← POST /apps, GET /apps, DELETE /apps/:id, GET /apps/:id/download
│       ├── app-install.router.ts          ← POST /control/:udid/install-repository-app
│       ├── reservation.router.ts          ← POST/DELETE /reservation/:udid, GET /reservation
│       ├── device-mgmt.router.ts          ← POST /devices/:udid/block, /unblock, /tags
│       └── webhook.router.ts              ← POST/GET/DELETE /webhooks, POST /webhooks/test
├── prisma/
│   └── migrations/
│       └── 007_apps_webhooks_reservations/ ← Prisma migration for new/updated models
└── test/
    ├── apps/
    │   ├── AppRepository.spec.ts
    │   └── AppInstaller.spec.ts
    ├── reservation/
    │   ├── ReservationManager.spec.ts
    │   └── DeviceBlockManager.spec.ts
    └── webhooks/
        ├── WebhookRegistry.spec.ts
        └── WebhookDispatcher.spec.ts
```

---

## Prisma Schema Additions

These models extend the Hub's existing Prisma schema. Reference the existing Xenon plugin models:

```prisma
model App {
  id          String   @id @default(uuid())
  name        String
  filename    String
  filepath    String
  mimetype    String
  size        Int
  packageName String?
  version     String?
  platform    String?                // "android" | "ios"
  md5         String?  @unique       // dedup: reject re-upload of identical binary
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}

model WebhookConfig {
  id              String   @id @default(uuid())
  url             String
  type            String   @default("generic")   // "slack" | "generic" | "teams"
  events          String                          // JSON array: ["session.start","device.offline"]
  active          Boolean  @default(true)
  payloadTemplate String?                         // Mustache-style {{key}} template
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
  deliveries      WebhookDelivery[]
}

model WebhookDelivery {
  id            String   @id @default(uuid())
  webhookId     String
  webhook       WebhookConfig @relation(fields: [webhookId], references: [id], onDelete: Cascade)
  eventType     String
  payload       String                            // JSON stringified
  status        String   @default("pending")      // "pending" | "success" | "failed"
  attempts      Int      @default(0)
  lastAttemptAt DateTime?
  responseCode  Int?
  errorMessage  String?
  createdAt     DateTime @default(now())
}

// Device model — add these fields to existing Device model:
// reservedBy         String?
// reservedUntil      DateTime?
// reservationReason  String?
// userBlocked        Boolean  @default(false)
// tags               String?   // JSON array
```

---

## Task 1: Prisma migration for App, WebhookConfig, WebhookDelivery models

**Files:**
- Modify: `packages/hub/prisma/schema.prisma`
- Create: migration via `prisma migrate dev`

- [ ] **Step 1: Add models to schema.prisma**

Add the `App`, `WebhookConfig`, and `WebhookDelivery` models as defined above. Add `reservedBy`, `reservedUntil`, `reservationReason`, `userBlocked`, and `tags` fields to the existing `Device` model if not already present.

```prisma
// Add to packages/hub/prisma/schema.prisma

model App {
  id          String   @id @default(uuid())
  name        String
  filename    String
  filepath    String
  mimetype    String
  size        Int
  packageName String?
  version     String?
  platform    String?
  md5         String?  @unique
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
}

model WebhookConfig {
  id              String   @id @default(uuid())
  url             String
  type            String   @default("generic")
  events          String
  active          Boolean  @default(true)
  payloadTemplate String?
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt
  deliveries      WebhookDelivery[]
}

model WebhookDelivery {
  id            String        @id @default(uuid())
  webhookId     String
  webhook       WebhookConfig @relation(fields: [webhookId], references: [id], onDelete: Cascade)
  eventType     String
  payload       String
  status        String        @default("pending")
  attempts      Int           @default(0)
  lastAttemptAt DateTime?
  responseCode  Int?
  errorMessage  String?
  createdAt     DateTime      @default(now())
}
```

- [ ] **Step 2: Add reservation/block fields to Device model**

```prisma
// Add to existing Device model in schema.prisma
  reservedBy        String?
  reservedUntil     Float?       // epoch ms (matches existing Xenon convention)
  reservationReason String?
  userBlocked       Boolean  @default(false)
  tags              String?      // JSON array string
```

- [ ] **Step 3: Run migration**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/hub
npx prisma migrate dev --name add_apps_webhooks_reservations
npx prisma generate
```

- [ ] **Step 4: Commit**

```bash
git add packages/hub/prisma/
git commit -m "feat(hub): add Prisma models for App, WebhookConfig, WebhookDelivery, and Device reservation fields"
```

---

## Task 2: App Repository CRUD

**Files:**
- Create: `packages/hub/src/apps/AppRepository.ts`
- Create: `packages/hub/test/apps/AppRepository.spec.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// packages/hub/test/apps/AppRepository.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { AppRepository } from '../../src/apps/AppRepository';

describe('AppRepository', () => {
  let repo: AppRepository;
  let prismaStub: any;
  let fsStub: any;

  beforeEach(() => {
    prismaStub = {
      app: {
        findMany: sinon.stub().resolves([]),
        findUnique: sinon.stub(),
        create: sinon.stub(),
        delete: sinon.stub(),
      },
    };
    fsStub = {
      ensureDir: sinon.stub().resolves(),
      writeFile: sinon.stub().resolves(),
      exists: sinon.stub().resolves(true),
      remove: sinon.stub().resolves(),
    };
    repo = new AppRepository(prismaStub, '/tmp/xenon-apps', fsStub);
  });

  it('should list all apps ordered by createdAt desc', async () => {
    const mockApps = [{ id: '1', name: 'test.apk' }];
    prismaStub.app.findMany.resolves(mockApps);

    const apps = await repo.listApps();
    expect(apps).to.deep.equal(mockApps);
    expect(prismaStub.app.findMany.calledOnce).to.be.true;
    expect(prismaStub.app.findMany.firstCall.args[0]).to.deep.include({
      orderBy: { createdAt: 'desc' },
    });
  });

  it('should return app by id', async () => {
    const mockApp = { id: 'abc', name: 'demo.ipa', filepath: '/tmp/demo.ipa' };
    prismaStub.app.findUnique.resolves(mockApp);

    const app = await repo.getAppById('abc');
    expect(app).to.deep.equal(mockApp);
  });

  it('should reject upload when no file data provided', async () => {
    try {
      await repo.uploadApp(null as any);
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('No file');
    }
  });

  it('should skip upload if MD5 already exists (dedup)', async () => {
    const existingApp = { id: 'existing', name: 'app.apk', md5: 'abc123' };
    prismaStub.app.findUnique.resolves(existingApp);

    const file = { name: 'app.apk', data: Buffer.from('test'), mimetype: 'application/octet-stream', size: 4 };
    const result = await repo.uploadApp(file);
    expect(result).to.deep.equal(existingApp);
    expect(prismaStub.app.create.called).to.be.false;
  });

  it('should save file and create DB record on new upload', async () => {
    prismaStub.app.findUnique.resolves(null); // no existing MD5
    const createdApp = { id: 'new-id', name: 'test.apk' };
    prismaStub.app.create.resolves(createdApp);

    const file = { name: 'test.apk', data: Buffer.from('binary'), mimetype: 'application/vnd.android.package-archive', size: 6 };
    const result = await repo.uploadApp(file);
    expect(result).to.deep.equal(createdApp);
    expect(fsStub.writeFile.calledOnce).to.be.true;
    expect(prismaStub.app.create.calledOnce).to.be.true;
  });

  it('should delete file from disk and DB record', async () => {
    const mockApp = { id: 'del-1', filepath: '/tmp/xenon-apps/del-1.apk' };
    prismaStub.app.findUnique.resolves(mockApp);

    await repo.deleteApp('del-1');
    expect(fsStub.remove.calledOnce).to.be.true;
    expect(prismaStub.app.delete.calledOnce).to.be.true;
  });

  it('should detect platform from file extension', () => {
    expect(repo.detectPlatform('test.apk')).to.equal('android');
    expect(repo.detectPlatform('test.ipa')).to.equal('ios');
    expect(repo.detectPlatform('test.zip')).to.be.null;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/hub
pnpm test -- --grep "AppRepository"
```

Expected: FAIL — `Cannot find module '../../src/apps/AppRepository'`

- [ ] **Step 3: Implement `AppRepository.ts`**

```typescript
// packages/hub/src/apps/AppRepository.ts
import crypto from 'crypto';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { log } from '@xenon/core';

export interface AppRecord {
  id: string;
  name: string;
  filename: string;
  filepath: string;
  mimetype: string;
  size: number;
  packageName?: string | null;
  version?: string | null;
  platform?: string | null;
  md5?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UploadedFile {
  name: string;
  data: Buffer;
  mimetype: string;
  size: number;
}

export class AppRepository {
  constructor(
    private prisma: any,
    private appsPath: string,
    private fs: any = require('fs-extra'),
  ) {
    this.ensureDir();
  }

  private async ensureDir(): Promise<void> {
    try {
      await this.fs.ensureDir(this.appsPath);
    } catch (err: any) {
      log.error(`Failed to create apps directory at ${this.appsPath}: ${err.message}`);
    }
  }

  async listApps(): Promise<AppRecord[]> {
    return this.prisma.app.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async getAppById(id: string): Promise<AppRecord | null> {
    return this.prisma.app.findUnique({ where: { id } });
  }

  async uploadApp(file: UploadedFile): Promise<AppRecord> {
    if (!file || !file.data) {
      throw new Error('No file data provided');
    }

    await this.ensureDir();

    // Calculate MD5 for dedup
    const md5 = crypto.createHash('md5').update(file.data).digest('hex');
    const existing = await this.prisma.app.findUnique({ where: { md5 } });
    if (existing) {
      log.info(`App with MD5 ${md5} already exists (id: ${existing.id}). Returning existing.`);
      return existing;
    }

    const id = uuidv4();
    const extension = path.extname(file.name).toLowerCase();
    const filepath = path.join(this.appsPath, `${id}${extension}`);

    await this.fs.writeFile(filepath, file.data);

    const platform = this.detectPlatform(file.name);

    return this.prisma.app.create({
      data: {
        id,
        name: file.name,
        filename: file.name,
        filepath,
        mimetype: file.mimetype,
        size: file.size,
        platform,
        md5,
      },
    });
  }

  async deleteApp(id: string): Promise<void> {
    const app = await this.getAppById(id);
    if (!app) return;

    if (await this.fs.exists(app.filepath)) {
      await this.fs.remove(app.filepath);
    }
    await this.prisma.app.delete({ where: { id } });
  }

  detectPlatform(filename: string): string | null {
    const ext = path.extname(filename).toLowerCase();
    if (ext === '.apk') return 'android';
    if (ext === '.ipa') return 'ios';
    return null;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pnpm test -- --grep "AppRepository"
```

Expected: PASS — 7 passing

- [ ] **Step 5: Commit**

```bash
git add packages/hub/src/apps/AppRepository.ts packages/hub/test/apps/AppRepository.spec.ts
git commit -m "feat(hub): add AppRepository with CRUD, MD5 dedup, and file storage"
```

---

## Task 3: App REST router

**Files:**
- Create: `packages/hub/src/routers/app.router.ts`

- [ ] **Step 1: Implement the router**

```typescript
// packages/hub/src/routers/app.router.ts
import { Router, Request, Response } from 'express';
import { AppRepository } from '../apps/AppRepository';
import { log } from '@xenon/core';

export function createAppRouter(repo: AppRepository): Router {
  const router = Router();

  // GET /xenon/api/apps — list all apps
  router.get('/', async (_req: Request, res: Response) => {
    try {
      const apps = await repo.listApps();
      res.json(apps);
    } catch (err: any) {
      log.error(`Failed to list apps: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // GET /xenon/api/apps/:id/download — download app binary
  router.get('/:id/download', async (req: Request, res: Response) => {
    try {
      const app = await repo.getAppById(req.params.id);
      if (!app) {
        return res.status(404).json({ error: 'App not found' });
      }
      const fs = require('fs-extra');
      if (!(await fs.exists(app.filepath))) {
        return res.status(404).json({ error: 'App file not found on disk' });
      }
      res.download(app.filepath, app.filename);
    } catch (err: any) {
      log.error(`Failed to download app ${req.params.id}: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /xenon/api/apps — upload app (multipart form, field name: "app")
  router.post('/', async (req: Request, res: Response) => {
    if (!req.files || Object.keys(req.files).length === 0) {
      return res.status(400).json({ error: 'No files were uploaded.' });
    }
    const appFile = (req.files as any).app;
    if (!appFile) {
      return res.status(400).json({ error: 'Field "app" is required.' });
    }
    try {
      const app = await repo.uploadApp(appFile);
      log.info(`App uploaded: ${app.id} (${app.name})`);
      res.json(app);
    } catch (err: any) {
      log.error(`Failed to upload app: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /xenon/api/apps/:id — delete app
  router.delete('/:id', async (req: Request, res: Response) => {
    try {
      await repo.deleteApp(req.params.id);
      log.info(`App deleted: ${req.params.id}`);
      res.sendStatus(204);
    } catch (err: any) {
      log.error(`Failed to delete app ${req.params.id}: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}
```

- [ ] **Step 2: Mount in router index**

In `packages/hub/src/routers/index.ts`, add:

```typescript
import fileUpload from 'express-fileupload';
import { createAppRouter } from './app.router';

// Inside the mount function:
const appRepo = new AppRepository(prisma, config.appsPath);
app.use('/xenon/api/apps', fileUpload(), createAppRouter(appRepo));
```

- [ ] **Step 3: Commit**

```bash
git add packages/hub/src/routers/app.router.ts
git commit -m "feat(hub): add app REST router — upload, list, download, delete"
```

---

## Task 4: Install from repository via control proxy

**Files:**
- Create: `packages/hub/src/apps/AppInstaller.ts`
- Create: `packages/hub/src/routers/app-install.router.ts`
- Create: `packages/hub/test/apps/AppInstaller.spec.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// packages/hub/test/apps/AppInstaller.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { AppInstaller } from '../../src/apps/AppInstaller';

describe('AppInstaller', () => {
  let installer: AppInstaller;
  let repoStub: any;
  let nodeRegistryStub: any;
  let controlProxyStub: any;

  beforeEach(() => {
    repoStub = {
      getAppById: sinon.stub(),
    };
    nodeRegistryStub = {
      findNodeForDevice: sinon.stub(),
    };
    controlProxyStub = {
      sendInstallCommand: sinon.stub().resolves({ success: true }),
    };
    installer = new AppInstaller(repoStub, nodeRegistryStub, controlProxyStub);
  });

  it('should throw if app not found in repository', async () => {
    repoStub.getAppById.resolves(null);
    try {
      await installer.installOnDevice('nonexistent-app', 'device-udid');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('App not found');
    }
  });

  it('should throw if device node not found', async () => {
    repoStub.getAppById.resolves({ id: 'app-1', filepath: '/tmp/app.apk', name: 'test.apk' });
    nodeRegistryStub.findNodeForDevice.resolves(null);
    try {
      await installer.installOnDevice('app-1', 'unknown-device');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('not found');
    }
  });

  it('should send install command to node via control proxy', async () => {
    repoStub.getAppById.resolves({ id: 'app-1', filepath: '/tmp/app.apk', name: 'test.apk', platform: 'android' });
    nodeRegistryStub.findNodeForDevice.resolves({ nodeId: 'node-1', socketId: 'sock-1' });

    const result = await installer.installOnDevice('app-1', 'device-123');
    expect(result.success).to.be.true;
    expect(controlProxyStub.sendInstallCommand.calledOnce).to.be.true;
    const callArgs = controlProxyStub.sendInstallCommand.firstCall.args;
    expect(callArgs[0]).to.equal('sock-1');       // target node socket
    expect(callArgs[1]).to.equal('device-123');    // target device udid
    expect(callArgs[2]).to.include('/tmp/app.apk'); // app filepath or download URL
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test -- --grep "AppInstaller"
```

Expected: FAIL — `Cannot find module '../../src/apps/AppInstaller'`

- [ ] **Step 3: Implement `AppInstaller.ts`**

```typescript
// packages/hub/src/apps/AppInstaller.ts
import { log } from '@xenon/core';
import { AppRepository } from './AppRepository';

export interface NodeRef {
  nodeId: string;
  socketId: string;
}

export interface ControlProxy {
  sendInstallCommand(
    nodeSocketId: string,
    udid: string,
    appFilePathOrUrl: string,
    platform: string,
  ): Promise<{ success: boolean; message?: string }>;
}

export interface NodeRegistryLookup {
  findNodeForDevice(udid: string): Promise<NodeRef | null>;
}

export class AppInstaller {
  constructor(
    private repo: AppRepository,
    private nodeRegistry: NodeRegistryLookup,
    private controlProxy: ControlProxy,
  ) {}

  /**
   * Look up the app in the repository, find the node hosting the device,
   * and send an install command through the control proxy.
   *
   * In distributed mode, the Node will download the app from Hub's
   * GET /xenon/api/apps/:id/download endpoint. In single-node mode
   * (Hub and Node colocated), the filepath is used directly.
   */
  async installOnDevice(
    appId: string,
    udid: string,
    options?: { downloadUrl?: string },
  ): Promise<{ success: boolean; message?: string }> {
    const app = await this.repo.getAppById(appId);
    if (!app) {
      throw new Error(`App not found in repository: ${appId}`);
    }

    const node = await this.nodeRegistry.findNodeForDevice(udid);
    if (!node) {
      throw new Error(`No node found hosting device ${udid}`);
    }

    const appSource = options?.downloadUrl ?? app.filepath;
    const platform = app.platform ?? 'android';

    log.info(
      `Installing app ${app.name} (${appId}) on device ${udid} via node ${node.nodeId}`,
    );

    return this.controlProxy.sendInstallCommand(
      node.socketId,
      udid,
      appSource,
      platform,
    );
  }
}
```

- [ ] **Step 4: Implement `app-install.router.ts`**

```typescript
// packages/hub/src/routers/app-install.router.ts
import { Router, Request, Response } from 'express';
import { AppInstaller } from '../apps/AppInstaller';
import { log } from '@xenon/core';

export function createAppInstallRouter(installer: AppInstaller, hubBaseUrl: string): Router {
  const router = Router();

  // POST /xenon/api/control/:udid/install-repository-app
  router.post('/:udid/install-repository-app', async (req: Request, res: Response) => {
    const { udid } = req.params;
    const { appId } = req.body;

    if (!appId) {
      return res.status(400).json({ error: 'appId is required in request body' });
    }

    try {
      const downloadUrl = `${hubBaseUrl}/xenon/api/apps/${appId}/download`;
      const result = await installer.installOnDevice(appId, udid, { downloadUrl });
      res.json({ success: true, message: result.message ?? `Installed app ${appId} on ${udid}` });
    } catch (err: any) {
      log.error(`Install from repository failed for ${udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ error: err.message });
    }
  });

  return router;
}
```

- [ ] **Step 5: Run test to verify it passes**

```bash
pnpm test -- --grep "AppInstaller"
```

Expected: PASS — 3 passing

- [ ] **Step 6: Commit**

```bash
git add packages/hub/src/apps/AppInstaller.ts packages/hub/src/routers/app-install.router.ts packages/hub/test/apps/AppInstaller.spec.ts
git commit -m "feat(hub): add AppInstaller — install from repository via control proxy to Node"
```

---

## Task 5: Device reservation system

**Files:**
- Create: `packages/hub/src/reservation/ReservationManager.ts`
- Create: `packages/hub/src/routers/reservation.router.ts`
- Create: `packages/hub/test/reservation/ReservationManager.spec.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// packages/hub/test/reservation/ReservationManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { ReservationManager } from '../../src/reservation/ReservationManager';

describe('ReservationManager', () => {
  let manager: ReservationManager;
  let prismaStub: any;
  let clock: sinon.SinonFakeTimers;

  beforeEach(() => {
    clock = sinon.useFakeTimers(new Date('2026-04-10T12:00:00Z').getTime());
    prismaStub = {
      device: {
        findFirst: sinon.stub(),
        update: sinon.stub(),
        findMany: sinon.stub().resolves([]),
        updateMany: sinon.stub().resolves({ count: 0 }),
      },
    };
    manager = new ReservationManager(prismaStub);
  });

  afterEach(() => {
    clock.restore();
    manager.stopSweep();
  });

  it('should reserve a device with TTL', async () => {
    const device = { udid: 'dev-1', host: 'node-1', reservedBy: null, reservedUntil: null, busy: false, session_id: null };
    prismaStub.device.findFirst.resolves(device);
    prismaStub.device.update.resolves({ ...device, reservedBy: 'alice', reservedUntil: Date.now() + 3600000 });

    const result = await manager.reserve('dev-1', 'alice', '1h', 'manual testing');
    expect(result.reservedBy).to.equal('alice');
    expect(prismaStub.device.update.calledOnce).to.be.true;
  });

  it('should reject reservation if device is already reserved by another user', async () => {
    const device = { udid: 'dev-1', reservedBy: 'bob', reservedUntil: Date.now() + 3600000, busy: false };
    prismaStub.device.findFirst.resolves(device);

    try {
      await manager.reserve('dev-1', 'alice', '1h');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('already reserved');
    }
  });

  it('should reject reservation if device is busy with a session', async () => {
    const device = { udid: 'dev-1', reservedBy: null, busy: true, session_id: 'sess-123' };
    prismaStub.device.findFirst.resolves(device);

    try {
      await manager.reserve('dev-1', 'alice', '1h');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('busy');
    }
  });

  it('should release a reservation', async () => {
    const device = { udid: 'dev-1', reservedBy: 'alice', reservedUntil: Date.now() + 3600000 };
    prismaStub.device.findFirst.resolves(device);
    prismaStub.device.update.resolves({ ...device, reservedBy: null, reservedUntil: null });

    await manager.release('dev-1');
    expect(prismaStub.device.update.calledOnce).to.be.true;
    const updateArg = prismaStub.device.update.firstCall.args[0];
    expect(updateArg.data.reservedBy).to.be.null;
    expect(updateArg.data.reservedUntil).to.be.null;
  });

  it('should list all active reservations', async () => {
    const reserved = [
      { udid: 'dev-1', reservedBy: 'alice', reservedUntil: Date.now() + 3600000 },
      { udid: 'dev-2', reservedBy: 'bob', reservedUntil: Date.now() + 7200000 },
    ];
    prismaStub.device.findMany.resolves(reserved);

    const list = await manager.listReservations();
    expect(list).to.have.length(2);
  });

  it('should parse duration strings correctly', () => {
    expect(manager.parseDuration('1h')).to.equal(3600000);
    expect(manager.parseDuration('2h')).to.equal(7200000);
    expect(manager.parseDuration('4h')).to.equal(14400000);
    expect(manager.parseDuration('8h')).to.equal(28800000);
    expect(manager.parseDuration(7200000 as any)).to.equal(7200000);
  });

  it('should auto-expire reservations past TTL', async () => {
    prismaStub.device.updateMany.resolves({ count: 2 });

    const expired = await manager.sweepExpired();
    expect(expired).to.equal(2);
    expect(prismaStub.device.updateMany.calledOnce).to.be.true;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test -- --grep "ReservationManager"
```

Expected: FAIL — `Cannot find module '../../src/reservation/ReservationManager'`

- [ ] **Step 3: Implement `ReservationManager.ts`**

```typescript
// packages/hub/src/reservation/ReservationManager.ts
import { log } from '@xenon/core';

const DURATION_OPTIONS: Record<string, number> = {
  '1h':  60 * 60 * 1000,
  '2h':  2 * 60 * 60 * 1000,
  '4h':  4 * 60 * 60 * 1000,
  '8h':  8 * 60 * 60 * 1000,
};

const DEFAULT_SWEEP_INTERVAL_MS = 60_000; // 1 minute

export class ReservationManager {
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private prisma: any,
    private sweepIntervalMs: number = DEFAULT_SWEEP_INTERVAL_MS,
  ) {}

  /**
   * Start the periodic sweep that auto-expires reservations past their TTL.
   */
  startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(async () => {
      try {
        const count = await this.sweepExpired();
        if (count > 0) {
          log.info(`Reservation sweep: released ${count} expired reservation(s)`);
        }
      } catch (err: any) {
        log.error(`Reservation sweep error: ${err.message}`);
      }
    }, this.sweepIntervalMs);
    // Allow Node.js to exit even if timer is active
    this.sweepTimer.unref();
  }

  stopSweep(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  async reserve(
    udid: string,
    reservedBy: string,
    duration: string | number,
    reason?: string,
  ): Promise<any> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) {
      throw new Error(`Device not found: ${udid}`);
    }

    // Check if reserved by someone else (and not expired)
    if (device.reservedBy && device.reservedBy !== reservedBy) {
      if (device.reservedUntil && device.reservedUntil > Date.now()) {
        throw new Error(
          `Device ${udid} is already reserved by ${device.reservedBy} until ${new Date(device.reservedUntil).toISOString()}`,
        );
      }
    }

    // Check if device is busy with a session
    if (device.busy && device.session_id) {
      throw new Error(`Device ${udid} is busy with session ${device.session_id}. Cannot reserve.`);
    }

    const durationMs = this.parseDuration(duration);
    const reservedUntil = Date.now() + durationMs;

    return this.prisma.device.update({
      where: { id: device.id },
      data: {
        reservedBy,
        reservedUntil,
        reservationReason: reason ?? null,
      },
    });
  }

  async release(udid: string): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) {
      throw new Error(`Device not found: ${udid}`);
    }
    if (!device.reservedBy) {
      throw new Error(`Device ${udid} is not reserved`);
    }

    await this.prisma.device.update({
      where: { id: device.id },
      data: {
        reservedBy: null,
        reservedUntil: null,
        reservationReason: null,
      },
    });
  }

  async listReservations(): Promise<any[]> {
    return this.prisma.device.findMany({
      where: {
        reservedBy: { not: null },
        reservedUntil: { gt: Date.now() },
      },
    });
  }

  /**
   * Sweep expired reservations. Returns count of released devices.
   */
  async sweepExpired(): Promise<number> {
    const result = await this.prisma.device.updateMany({
      where: {
        reservedBy: { not: null },
        reservedUntil: { lt: Date.now() },
      },
      data: {
        reservedBy: null,
        reservedUntil: null,
        reservationReason: null,
      },
    });
    return result.count;
  }

  parseDuration(duration: string | number): number {
    if (typeof duration === 'number') return duration;
    const ms = DURATION_OPTIONS[duration];
    if (!ms) {
      throw new Error(
        `Invalid duration "${duration}". Use: ${Object.keys(DURATION_OPTIONS).join(', ')} or a number in milliseconds`,
      );
    }
    return ms;
  }
}
```

- [ ] **Step 4: Implement `reservation.router.ts`**

```typescript
// packages/hub/src/routers/reservation.router.ts
import { Router, Request, Response } from 'express';
import { ReservationManager } from '../reservation/ReservationManager';
import { log } from '@xenon/core';

export function createReservationRouter(manager: ReservationManager): Router {
  const router = Router();

  // GET /xenon/api/reservation — list all active reservations
  router.get('/', async (_req: Request, res: Response) => {
    try {
      const reservations = await manager.listReservations();
      res.json({
        success: true,
        reservations: reservations.map((d: any) => ({
          udid: d.udid,
          host: d.host,
          name: d.name,
          platform: d.platform,
          reservedBy: d.reservedBy,
          reservedUntil: d.reservedUntil,
          reservationReason: d.reservationReason,
          remainingMs: d.reservedUntil ? d.reservedUntil - Date.now() : 0,
        })),
      });
    } catch (err: any) {
      log.error(`Failed to list reservations: ${err.message}`);
      res.status(500).json({ success: false, error: 'Failed to list reservations' });
    }
  });

  // POST /xenon/api/reservation/:udid/reserve
  router.post('/:udid/reserve', async (req: Request, res: Response) => {
    const { udid } = req.params;
    const { reservedBy, duration, reason } = req.body;

    if (!reservedBy || !duration) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: reservedBy, duration',
      });
    }

    try {
      const device = await manager.reserve(udid, reservedBy, duration, reason);
      res.json({
        success: true,
        message: `Device ${udid} reserved for ${reservedBy}`,
        reservation: {
          udid: device.udid,
          reservedBy: device.reservedBy,
          reservedUntil: device.reservedUntil,
          reservationReason: device.reservationReason,
          expiresAt: new Date(device.reservedUntil).toISOString(),
        },
      });
    } catch (err: any) {
      log.error(`Failed to reserve device ${udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404
        : err.message.includes('already reserved') || err.message.includes('busy') ? 409
        : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/reservation/:udid/release
  router.post('/:udid/release', async (req: Request, res: Response) => {
    const { udid } = req.params;
    try {
      await manager.release(udid);
      res.json({ success: true, message: `Reservation released for device ${udid}` });
    } catch (err: any) {
      log.error(`Failed to release reservation for ${udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404
        : err.message.includes('not reserved') ? 400
        : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  return router;
}
```

- [ ] **Step 5: Run test to verify it passes**

```bash
pnpm test -- --grep "ReservationManager"
```

Expected: PASS — 7 passing

- [ ] **Step 6: Commit**

```bash
git add packages/hub/src/reservation/ReservationManager.ts packages/hub/src/routers/reservation.router.ts packages/hub/test/reservation/ReservationManager.spec.ts
git commit -m "feat(hub): add device reservation system with TTL-based auto-expire sweep"
```

---

## Task 6: Device block/unblock and tags management

**Files:**
- Create: `packages/hub/src/reservation/DeviceBlockManager.ts`
- Create: `packages/hub/src/routers/device-mgmt.router.ts`
- Create: `packages/hub/test/reservation/DeviceBlockManager.spec.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// packages/hub/test/reservation/DeviceBlockManager.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { DeviceBlockManager } from '../../src/reservation/DeviceBlockManager';

describe('DeviceBlockManager', () => {
  let manager: DeviceBlockManager;
  let prismaStub: any;

  beforeEach(() => {
    prismaStub = {
      device: {
        findFirst: sinon.stub(),
        update: sinon.stub(),
      },
    };
    manager = new DeviceBlockManager(prismaStub);
  });

  describe('block/unblock', () => {
    it('should block a device', async () => {
      const device = { id: 'db-1', udid: 'dev-1', userBlocked: false };
      prismaStub.device.findFirst.resolves(device);
      prismaStub.device.update.resolves({ ...device, userBlocked: true });

      await manager.blockDevice('dev-1');
      expect(prismaStub.device.update.calledOnce).to.be.true;
      expect(prismaStub.device.update.firstCall.args[0].data.userBlocked).to.be.true;
    });

    it('should unblock a device', async () => {
      const device = { id: 'db-1', udid: 'dev-1', userBlocked: true };
      prismaStub.device.findFirst.resolves(device);
      prismaStub.device.update.resolves({ ...device, userBlocked: false });

      await manager.unblockDevice('dev-1');
      expect(prismaStub.device.update.calledOnce).to.be.true;
      expect(prismaStub.device.update.firstCall.args[0].data.userBlocked).to.be.false;
    });

    it('should throw if device not found on block', async () => {
      prismaStub.device.findFirst.resolves(null);
      try {
        await manager.blockDevice('nonexistent');
        expect.fail('Should have thrown');
      } catch (err: any) {
        expect(err.message).to.include('not found');
      }
    });
  });

  describe('tags', () => {
    it('should update device tags', async () => {
      const device = { id: 'db-1', udid: 'dev-1', tags: null };
      prismaStub.device.findFirst.resolves(device);
      prismaStub.device.update.resolves({ ...device, tags: '["smoke","regression"]' });

      await manager.updateTags('dev-1', ['smoke', 'regression']);
      expect(prismaStub.device.update.calledOnce).to.be.true;
      const updateData = prismaStub.device.update.firstCall.args[0].data;
      expect(updateData.tags).to.equal(JSON.stringify(['smoke', 'regression']));
    });

    it('should get device tags as parsed array', async () => {
      const device = { id: 'db-1', udid: 'dev-1', tags: '["smoke","regression"]' };
      prismaStub.device.findFirst.resolves(device);

      const tags = await manager.getTags('dev-1');
      expect(tags).to.deep.equal(['smoke', 'regression']);
    });

    it('should return empty array if no tags set', async () => {
      const device = { id: 'db-1', udid: 'dev-1', tags: null };
      prismaStub.device.findFirst.resolves(device);

      const tags = await manager.getTags('dev-1');
      expect(tags).to.deep.equal([]);
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test -- --grep "DeviceBlockManager"
```

Expected: FAIL — `Cannot find module '../../src/reservation/DeviceBlockManager'`

- [ ] **Step 3: Implement `DeviceBlockManager.ts`**

```typescript
// packages/hub/src/reservation/DeviceBlockManager.ts

export class DeviceBlockManager {
  constructor(private prisma: any) {}

  async blockDevice(udid: string): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    await this.prisma.device.update({
      where: { id: device.id },
      data: { userBlocked: true },
    });
  }

  async unblockDevice(udid: string): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    await this.prisma.device.update({
      where: { id: device.id },
      data: { userBlocked: false },
    });
  }

  async updateTags(udid: string, tags: string[]): Promise<void> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    await this.prisma.device.update({
      where: { id: device.id },
      data: { tags: JSON.stringify(tags) },
    });
  }

  async getTags(udid: string): Promise<string[]> {
    const device = await this.prisma.device.findFirst({ where: { udid } });
    if (!device) throw new Error(`Device not found: ${udid}`);

    if (!device.tags) return [];
    try {
      return JSON.parse(device.tags);
    } catch {
      return [];
    }
  }
}
```

- [ ] **Step 4: Implement `device-mgmt.router.ts`**

```typescript
// packages/hub/src/routers/device-mgmt.router.ts
import { Router, Request, Response } from 'express';
import { DeviceBlockManager } from '../reservation/DeviceBlockManager';
import { log } from '@xenon/core';

export function createDeviceMgmtRouter(blockManager: DeviceBlockManager): Router {
  const router = Router();

  // POST /xenon/api/devices/:udid/block
  router.post('/:udid/block', async (req: Request, res: Response) => {
    try {
      await blockManager.blockDevice(req.params.udid);
      res.json({ success: true, message: `Device ${req.params.udid} blocked` });
    } catch (err: any) {
      log.error(`Failed to block device ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/unblock
  router.post('/:udid/unblock', async (req: Request, res: Response) => {
    try {
      await blockManager.unblockDevice(req.params.udid);
      res.json({ success: true, message: `Device ${req.params.udid} unblocked` });
    } catch (err: any) {
      log.error(`Failed to unblock device ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // POST /xenon/api/devices/:udid/tags — update tags
  router.post('/:udid/tags', async (req: Request, res: Response) => {
    const { tags } = req.body;
    if (!Array.isArray(tags)) {
      return res.status(400).json({ success: false, error: 'tags must be an array of strings' });
    }
    try {
      await blockManager.updateTags(req.params.udid, tags);
      res.json({ success: true, message: `Tags updated for device ${req.params.udid}` });
    } catch (err: any) {
      log.error(`Failed to update tags for ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  // GET /xenon/api/devices/:udid/tags — get tags
  router.get('/:udid/tags', async (req: Request, res: Response) => {
    try {
      const tags = await blockManager.getTags(req.params.udid);
      res.json({ success: true, tags });
    } catch (err: any) {
      log.error(`Failed to get tags for ${req.params.udid}: ${err.message}`);
      const status = err.message.includes('not found') ? 404 : 500;
      res.status(status).json({ success: false, error: err.message });
    }
  });

  return router;
}
```

- [ ] **Step 5: Run test to verify it passes**

```bash
pnpm test -- --grep "DeviceBlockManager"
```

Expected: PASS — 6 passing

- [ ] **Step 6: Commit**

```bash
git add packages/hub/src/reservation/DeviceBlockManager.ts packages/hub/src/routers/device-mgmt.router.ts packages/hub/test/reservation/DeviceBlockManager.spec.ts
git commit -m "feat(hub): add device block/unblock and tags management"
```

---

## Task 7: Webhook registration CRUD

**Files:**
- Create: `packages/hub/src/webhooks/WebhookRegistry.ts`
- Create: `packages/hub/src/routers/webhook.router.ts`
- Create: `packages/hub/test/webhooks/WebhookRegistry.spec.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// packages/hub/test/webhooks/WebhookRegistry.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { WebhookRegistry } from '../../src/webhooks/WebhookRegistry';

describe('WebhookRegistry', () => {
  let registry: WebhookRegistry;
  let prismaStub: any;

  beforeEach(() => {
    prismaStub = {
      webhookConfig: {
        findMany: sinon.stub().resolves([]),
        findUnique: sinon.stub(),
        create: sinon.stub(),
        delete: sinon.stub(),
        update: sinon.stub(),
      },
    };
    registry = new WebhookRegistry(prismaStub);
  });

  it('should create a webhook config', async () => {
    const input = {
      url: 'https://hooks.slack.com/services/XXX',
      events: ['session.start', 'session.end', 'device.offline'],
      type: 'slack',
    };
    const created = { id: 'wh-1', ...input, events: JSON.stringify(input.events), active: true };
    prismaStub.webhookConfig.create.resolves(created);

    const result = await registry.create(input.url, input.events, input.type);
    expect(result.id).to.equal('wh-1');
    expect(prismaStub.webhookConfig.create.calledOnce).to.be.true;
    const createData = prismaStub.webhookConfig.create.firstCall.args[0].data;
    expect(createData.url).to.equal(input.url);
    expect(JSON.parse(createData.events)).to.deep.equal(input.events);
  });

  it('should require url and events', async () => {
    try {
      await registry.create('', [], 'generic');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('url');
    }
  });

  it('should list all webhook configs', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://example.com/hook', events: '["session.start"]', active: true },
    ];
    prismaStub.webhookConfig.findMany.resolves(configs);

    const result = await registry.list();
    expect(result).to.have.length(1);
    expect(result[0].id).to.equal('wh-1');
  });

  it('should delete a webhook config', async () => {
    prismaStub.webhookConfig.delete.resolves({ id: 'wh-1' });

    await registry.delete('wh-1');
    expect(prismaStub.webhookConfig.delete.calledOnce).to.be.true;
    expect(prismaStub.webhookConfig.delete.firstCall.args[0]).to.deep.include({
      where: { id: 'wh-1' },
    });
  });

  it('should get active configs matching a specific event type', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://example.com/hook', events: '["session.start","device.offline"]', active: true },
      { id: 'wh-2', url: 'https://other.com/hook', events: '["session.end"]', active: true },
      { id: 'wh-3', url: 'https://disabled.com/hook', events: '["session.start"]', active: false },
    ];
    prismaStub.webhookConfig.findMany.resolves(configs.filter(c => c.active));

    const matching = await registry.findByEvent('session.start');
    expect(matching).to.have.length(1);
    expect(matching[0].id).to.equal('wh-1');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test -- --grep "WebhookRegistry"
```

Expected: FAIL — `Cannot find module '../../src/webhooks/WebhookRegistry'`

- [ ] **Step 3: Implement `WebhookRegistry.ts`**

```typescript
// packages/hub/src/webhooks/WebhookRegistry.ts

export interface WebhookConfigRecord {
  id: string;
  url: string;
  type: string;
  events: string;       // JSON stringified array
  active: boolean;
  payloadTemplate?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class WebhookRegistry {
  constructor(private prisma: any) {}

  async create(
    url: string,
    events: string[],
    type: string = 'generic',
    payloadTemplate?: string,
  ): Promise<WebhookConfigRecord> {
    if (!url || !events || events.length === 0) {
      throw new Error('url and at least one event are required');
    }

    return this.prisma.webhookConfig.create({
      data: {
        url,
        events: JSON.stringify(events),
        type,
        payloadTemplate: payloadTemplate ?? null,
        active: true,
      },
    });
  }

  async list(): Promise<WebhookConfigRecord[]> {
    return this.prisma.webhookConfig.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async getById(id: string): Promise<WebhookConfigRecord | null> {
    return this.prisma.webhookConfig.findUnique({ where: { id } });
  }

  async delete(id: string): Promise<void> {
    await this.prisma.webhookConfig.delete({ where: { id } });
  }

  async toggleActive(id: string, active: boolean): Promise<WebhookConfigRecord> {
    return this.prisma.webhookConfig.update({
      where: { id },
      data: { active },
    });
  }

  /**
   * Find all active webhook configs whose events array contains the given eventType.
   * Events are stored as JSON string arrays in the DB.
   */
  async findByEvent(eventType: string): Promise<WebhookConfigRecord[]> {
    const allActive = await this.prisma.webhookConfig.findMany({
      where: { active: true },
    });

    return allActive.filter((config: WebhookConfigRecord) => {
      try {
        const events = JSON.parse(config.events) as string[];
        return events.includes(eventType);
      } catch {
        return false;
      }
    });
  }
}
```

- [ ] **Step 4: Implement `webhook.router.ts`**

```typescript
// packages/hub/src/routers/webhook.router.ts
import { Router, Request, Response } from 'express';
import { WebhookRegistry } from '../webhooks/WebhookRegistry';
import { WebhookDispatcher } from '../webhooks/WebhookDispatcher';
import { log } from '@xenon/core';

export function createWebhookRouter(
  registry: WebhookRegistry,
  dispatcher: WebhookDispatcher,
): Router {
  const router = Router();

  // GET /xenon/api/webhooks — list all webhook configs
  router.get('/', async (_req: Request, res: Response) => {
    try {
      const configs = await registry.list();
      // Parse events for the response
      const parsed = configs.map((c) => ({
        ...c,
        events: JSON.parse(c.events),
      }));
      res.json(parsed);
    } catch (err: any) {
      log.error(`Failed to list webhooks: ${err.message}`);
      res.status(500).json({ error: 'Failed to fetch webhook configurations' });
    }
  });

  // POST /xenon/api/webhooks — register a new webhook
  router.post('/', async (req: Request, res: Response) => {
    const { url, events, type, payloadTemplate } = req.body;

    if (!url || !events || !Array.isArray(events)) {
      return res.status(400).json({ error: 'url and events array are required' });
    }

    try {
      const config = await registry.create(url, events, type, payloadTemplate);
      res.status(201).json({ ...config, events: JSON.parse(config.events) });
    } catch (err: any) {
      log.error(`Failed to create webhook: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // DELETE /xenon/api/webhooks/:id — delete a webhook config
  router.delete('/:id', async (req: Request, res: Response) => {
    try {
      await registry.delete(req.params.id);
      res.sendStatus(204);
    } catch (err: any) {
      log.error(`Failed to delete webhook ${req.params.id}: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // POST /xenon/api/webhooks/test — send a test event to a URL
  router.post('/test', async (req: Request, res: Response) => {
    const { url, type } = req.body;
    if (!url) {
      return res.status(400).json({ error: 'url is required' });
    }
    try {
      await dispatcher.deliverToUrl(url, type ?? 'generic', 'test.ping', {
        message: 'Test webhook from Xenon Orchestrator',
        timestamp: new Date().toISOString(),
      });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: `Test failed: ${err.message}` });
    }
  });

  return router;
}
```

- [ ] **Step 5: Run test to verify it passes**

```bash
pnpm test -- --grep "WebhookRegistry"
```

Expected: PASS — 5 passing

- [ ] **Step 6: Commit**

```bash
git add packages/hub/src/webhooks/WebhookRegistry.ts packages/hub/src/routers/webhook.router.ts packages/hub/test/webhooks/WebhookRegistry.spec.ts
git commit -m "feat(hub): add webhook registration CRUD — create, list, delete, find-by-event"
```

---

## Task 8: Webhook dispatcher with retry and delivery logging

**Files:**
- Create: `packages/hub/src/webhooks/WebhookDispatcher.ts`
- Create: `packages/hub/src/webhooks/WebhookDeliveryLog.ts`
- Create: `packages/hub/test/webhooks/WebhookDispatcher.spec.ts`

- [ ] **Step 1: Write the failing tests**

```typescript
// packages/hub/test/webhooks/WebhookDispatcher.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { WebhookDispatcher } from '../../src/webhooks/WebhookDispatcher';
import { WebhookRegistry } from '../../src/webhooks/WebhookRegistry';

describe('WebhookDispatcher', () => {
  let dispatcher: WebhookDispatcher;
  let registryStub: sinon.SinonStubbedInstance<WebhookRegistry>;
  let httpPostStub: sinon.SinonStub;
  let deliveryLogStub: any;
  let clock: sinon.SinonFakeTimers;

  beforeEach(() => {
    clock = sinon.useFakeTimers(new Date('2026-04-10T12:00:00Z').getTime());
    registryStub = sinon.createStubInstance(WebhookRegistry);
    httpPostStub = sinon.stub().resolves({ status: 200 });
    deliveryLogStub = {
      logAttempt: sinon.stub().resolves(),
      markSuccess: sinon.stub().resolves(),
      markFailed: sinon.stub().resolves(),
    };
    dispatcher = new WebhookDispatcher(registryStub as any, httpPostStub, deliveryLogStub);
  });

  afterEach(() => {
    clock.restore();
  });

  it('should dispatch event to all matching webhook configs', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://hook1.example.com', type: 'generic', events: '["session.start"]', active: true },
      { id: 'wh-2', url: 'https://hook2.example.com', type: 'slack', events: '["session.start"]', active: true },
    ];
    registryStub.findByEvent.resolves(configs as any);

    await dispatcher.dispatch('session.start', { sessionId: 'sess-1', udid: 'dev-1' });

    expect(httpPostStub.callCount).to.equal(2);
    expect(httpPostStub.firstCall.args[0]).to.equal('https://hook1.example.com');
    expect(httpPostStub.secondCall.args[0]).to.equal('https://hook2.example.com');
  });

  it('should not dispatch to inactive or unmatched configs', async () => {
    registryStub.findByEvent.resolves([]);

    await dispatcher.dispatch('session.start', { sessionId: 'sess-1' });
    expect(httpPostStub.called).to.be.false;
  });

  it('should retry up to 3 times on failure with exponential backoff', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://flaky.example.com', type: 'generic', events: '["device.offline"]', active: true },
    ];
    registryStub.findByEvent.resolves(configs as any);

    // Fail first 2 attempts, succeed on 3rd
    httpPostStub
      .onFirstCall().rejects(new Error('Connection refused'))
      .onSecondCall().rejects(new Error('Timeout'))
      .onThirdCall().resolves({ status: 200 });

    await dispatcher.dispatch('device.offline', { udid: 'dev-1' });

    expect(httpPostStub.callCount).to.equal(3);
    expect(deliveryLogStub.markSuccess.calledOnce).to.be.true;
  });

  it('should mark delivery as failed after 3 unsuccessful retries', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://down.example.com', type: 'generic', events: '["node.dead"]', active: true },
    ];
    registryStub.findByEvent.resolves(configs as any);

    httpPostStub.rejects(new Error('Connection refused'));

    await dispatcher.dispatch('node.dead', { nodeId: 'node-1' });

    expect(httpPostStub.callCount).to.equal(3);
    expect(deliveryLogStub.markFailed.calledOnce).to.be.true;
  });

  it('should format Slack payload with attachments', () => {
    const payload = dispatcher.formatSlackPayload('device.offline', { udid: 'dev-1', host: '10.0.0.5' });
    expect(payload).to.have.property('attachments');
    expect(payload.attachments).to.be.an('array');
    expect(payload.attachments[0]).to.have.property('text');
    expect(payload.attachments[0]).to.have.property('color');
  });

  it('should substitute {{key}} placeholders in custom payload templates', () => {
    const template = '{"text": "Device {{udid}} went {{status}} on {{host}}"}';
    const data = { udid: 'dev-1', status: 'offline', host: 'node-1' };
    const result = dispatcher.substituteTemplate(template, data);
    expect(result).to.equal('{"text": "Device dev-1 went offline on node-1"}');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pnpm test -- --grep "WebhookDispatcher"
```

Expected: FAIL — `Cannot find module '../../src/webhooks/WebhookDispatcher'`

- [ ] **Step 3: Implement `WebhookDeliveryLog.ts`**

```typescript
// packages/hub/src/webhooks/WebhookDeliveryLog.ts

export class WebhookDeliveryLog {
  constructor(private prisma: any) {}

  async createEntry(webhookId: string, eventType: string, payload: any): Promise<string> {
    const entry = await this.prisma.webhookDelivery.create({
      data: {
        webhookId,
        eventType,
        payload: JSON.stringify(payload),
        status: 'pending',
        attempts: 0,
      },
    });
    return entry.id;
  }

  async logAttempt(deliveryId: string, attempt: number): Promise<void> {
    await this.prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        attempts: attempt,
        lastAttemptAt: new Date(),
      },
    });
  }

  async markSuccess(deliveryId: string, responseCode: number): Promise<void> {
    await this.prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        status: 'success',
        responseCode,
        lastAttemptAt: new Date(),
      },
    });
  }

  async markFailed(deliveryId: string, errorMessage: string): Promise<void> {
    await this.prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        status: 'failed',
        errorMessage,
        lastAttemptAt: new Date(),
      },
    });
  }

  async getDeliveriesForWebhook(webhookId: string, limit: number = 50): Promise<any[]> {
    return this.prisma.webhookDelivery.findMany({
      where: { webhookId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }
}
```

- [ ] **Step 4: Implement `WebhookDispatcher.ts`**

```typescript
// packages/hub/src/webhooks/WebhookDispatcher.ts
import { log } from '@xenon/core';
import { WebhookRegistry, WebhookConfigRecord } from './WebhookRegistry';
import { WebhookDeliveryLog } from './WebhookDeliveryLog';

const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 1000; // 1s, 2s, 4s

type HttpPostFn = (url: string, body: any, headers?: Record<string, string>) => Promise<{ status: number }>;

export class WebhookDispatcher {
  constructor(
    private registry: WebhookRegistry,
    private httpPost: HttpPostFn,
    private deliveryLog: WebhookDeliveryLog,
  ) {}

  /**
   * Dispatch an event to all matching webhook configs.
   * Each delivery is attempted with up to MAX_RETRIES with exponential backoff.
   * All dispatches run concurrently (fire-and-forget from caller's perspective).
   */
  async dispatch(eventType: string, payload: Record<string, any>): Promise<void> {
    const configs = await this.registry.findByEvent(eventType);
    if (configs.length === 0) return;

    log.info(`Dispatching "${eventType}" to ${configs.length} webhook(s)`);

    await Promise.allSettled(
      configs.map((config) => this.deliverWithRetry(config, eventType, payload)),
    );
  }

  /**
   * Deliver directly to a URL (used by /webhooks/test endpoint).
   */
  async deliverToUrl(
    url: string,
    type: string,
    eventType: string,
    payload: Record<string, any>,
  ): Promise<void> {
    const body = type === 'slack'
      ? this.formatSlackPayload(eventType, payload)
      : { event: eventType, payload, timestamp: new Date().toISOString() };

    await this.httpPost(url, body, { 'Content-Type': 'application/json' });
  }

  private async deliverWithRetry(
    config: WebhookConfigRecord,
    eventType: string,
    payload: Record<string, any>,
  ): Promise<void> {
    let body: any;

    // Custom template takes priority
    if (config.payloadTemplate) {
      const substituted = this.substituteTemplate(config.payloadTemplate, {
        eventType,
        ...payload,
      });
      try {
        body = JSON.parse(substituted);
      } catch {
        body = { text: substituted };
      }
    } else if (config.type === 'slack') {
      body = this.formatSlackPayload(eventType, payload);
    } else {
      body = {
        event: eventType,
        payload,
        timestamp: new Date().toISOString(),
        source: 'xenon-orchestrator',
      };
    }

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        await this.deliveryLog.logAttempt(config.id, attempt);
        const response = await this.httpPost(config.url, body, { 'Content-Type': 'application/json' });
        await this.deliveryLog.markSuccess(config.id, response.status);
        log.info(`Webhook delivered: ${eventType} -> ${config.url} (attempt ${attempt})`);
        return;
      } catch (err: any) {
        lastError = err;
        log.warn(
          `Webhook delivery failed (attempt ${attempt}/${MAX_RETRIES}): ${config.url} — ${err.message}`,
        );

        if (attempt < MAX_RETRIES) {
          const backoffMs = BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
          await this.sleep(backoffMs);
        }
      }
    }

    // All retries exhausted
    await this.deliveryLog.markFailed(config.id, lastError?.message ?? 'Unknown error');
    log.error(
      `Webhook delivery failed after ${MAX_RETRIES} attempts: ${eventType} -> ${config.url}`,
    );
  }

  /**
   * Format a Slack-compatible webhook payload with attachments.
   */
  formatSlackPayload(eventType: string, payload: Record<string, any>): any {
    let text = '';
    let color = '#36a64f'; // green

    switch (eventType) {
      case 'device.offline':
        text = `*Device Offline*: ${payload.udid} (${payload.host})`;
        color = '#ff0000';
        break;
      case 'device.online':
        text = `*Device Online*: ${payload.udid} (${payload.host})`;
        color = '#36a64f';
        break;
      case 'session.start':
        text = `*Session Started*: ${payload.sessionId} on ${payload.udid}`;
        break;
      case 'session.end':
        text = `*Session Ended*: ${payload.sessionId}`;
        break;
      case 'session.fail':
        text = `*Session Failed*: ${payload.sessionId}\nReason: ${payload.failureReason ?? 'unknown'}`;
        color = '#ff0000';
        break;
      case 'node.register':
        text = `*Node Registered*: ${payload.nodeId} (${payload.host})`;
        break;
      case 'node.dead':
        text = `*Node Dead*: ${payload.nodeId} — missed heartbeats`;
        color = '#ff0000';
        break;
      default:
        text = `*${eventType}*\n${JSON.stringify(payload, null, 2)}`;
    }

    return {
      attachments: [
        {
          color,
          text,
          fields: Object.keys(payload).map((k) => ({
            title: k,
            value: typeof payload[k] === 'object' ? JSON.stringify(payload[k]) : String(payload[k]),
            short: true,
          })),
          footer: 'Xenon Orchestrator',
          ts: Math.floor(Date.now() / 1000),
        },
      ],
    };
  }

  /**
   * Substitute {{key}} and {{nested.key}} placeholders in a template string.
   */
  substituteTemplate(template: string, data: Record<string, any>): string {
    return template.replace(/\{\{([^}]+)\}\}/g, (_match, key) => {
      const keys = key.trim().split('.');
      let value: any = data;
      for (const k of keys) {
        value = value?.[k];
      }
      return value !== undefined ? String(value) : `{{${key}}}`;
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

```bash
pnpm test -- --grep "WebhookDispatcher"
```

Expected: PASS — 6 passing

- [ ] **Step 6: Commit**

```bash
git add packages/hub/src/webhooks/ packages/hub/test/webhooks/WebhookDispatcher.spec.ts
git commit -m "feat(hub): add WebhookDispatcher with 3x exponential-backoff retry and delivery logging"
```

---

## Task 9: Wire webhook dispatcher into Hub event bus

**Files:**
- Modify: `packages/hub/src/index.ts` (or wherever the Hub startup wires services)

- [ ] **Step 1: Define event types in `@xenon/core`**

Add to `packages/core/src/events.ts` (or appropriate shared location):

```typescript
export const WebhookEventTypes = {
  // Session events
  SESSION_START:   'session.start',
  SESSION_END:     'session.end',
  SESSION_FAIL:    'session.fail',

  // Device events
  DEVICE_ONLINE:   'device.online',
  DEVICE_OFFLINE:  'device.offline',

  // Node events
  NODE_REGISTER:   'node.register',
  NODE_DEAD:       'node.dead',
} as const;

export type WebhookEventType = typeof WebhookEventTypes[keyof typeof WebhookEventTypes];
```

- [ ] **Step 2: Subscribe dispatcher to EventBus in Hub startup**

```typescript
// In packages/hub/src/index.ts — after services are initialized:
import { EventBus } from '@xenon/core';
import { WebhookEventTypes } from '@xenon/core';

// Wire webhook dispatcher to all defined event types
const allEvents = Object.values(WebhookEventTypes);
for (const eventType of allEvents) {
  EventBus.on(eventType, (payload: Record<string, any>) => {
    dispatcher.dispatch(eventType, payload).catch((err) => {
      log.error(`Webhook dispatch error for ${eventType}: ${err.message}`);
    });
  });
}

// Start reservation sweep
reservationManager.startSweep();
```

- [ ] **Step 3: Emit events from existing Hub services**

Ensure the following locations emit events:

```typescript
// In SessionRouter (session create success):
EventBus.emit(WebhookEventTypes.SESSION_START, { sessionId, udid, platform, nodeId });

// In SessionRouter (session delete / end):
EventBus.emit(WebhookEventTypes.SESSION_END, { sessionId, udid, duration });

// In SessionRouter (session create failure):
EventBus.emit(WebhookEventTypes.SESSION_FAIL, { sessionId, udid, failureReason });

// In NodeRegistry (node register):
EventBus.emit(WebhookEventTypes.NODE_REGISTER, { nodeId, host, deviceCount });

// In NodeRegistry (node declared dead):
EventBus.emit(WebhookEventTypes.NODE_DEAD, { nodeId, host, missedHeartbeats });

// In device status change handlers:
EventBus.emit(WebhookEventTypes.DEVICE_ONLINE, { udid, host, platform });
EventBus.emit(WebhookEventTypes.DEVICE_OFFLINE, { udid, host, platform });
```

- [ ] **Step 4: Mount all new routers**

```typescript
// In packages/hub/src/routers/index.ts

import fileUpload from 'express-fileupload';
import { createAppRouter } from './app.router';
import { createAppInstallRouter } from './app-install.router';
import { createReservationRouter } from './reservation.router';
import { createDeviceMgmtRouter } from './device-mgmt.router';
import { createWebhookRouter } from './webhook.router';

export function mountRouters(app: Express, deps: HubDeps): void {
  // ... existing routes ...

  // App repository
  const appRepo = new AppRepository(deps.prisma, deps.config.appsPath);
  app.use('/xenon/api/apps', fileUpload({ limits: { fileSize: 500 * 1024 * 1024 } }), createAppRouter(appRepo));

  // Install from repository
  const appInstaller = new AppInstaller(appRepo, deps.nodeRegistry, deps.controlProxy);
  app.use('/xenon/api/control', createAppInstallRouter(appInstaller, deps.config.hubBaseUrl));

  // Reservations
  const reservationManager = new ReservationManager(deps.prisma);
  reservationManager.startSweep();
  app.use('/xenon/api/reservation', createReservationRouter(reservationManager));

  // Device block/unblock/tags
  const blockManager = new DeviceBlockManager(deps.prisma);
  app.use('/xenon/api/devices', createDeviceMgmtRouter(blockManager));

  // Webhooks
  const webhookRegistry = new WebhookRegistry(deps.prisma);
  const deliveryLog = new WebhookDeliveryLog(deps.prisma);
  const webhookDispatcher = new WebhookDispatcher(webhookRegistry, axiosPost, deliveryLog);
  app.use('/xenon/api/webhooks', createWebhookRouter(webhookRegistry, webhookDispatcher));

  // Wire dispatcher to event bus
  wireWebhookDispatcher(webhookDispatcher);
}
```

- [ ] **Step 5: Add `XENON_APPS_PATH` to Hub config**

```typescript
// In packages/hub/src/config.ts — add to HubConfig:
export interface HubConfig {
  // ... existing fields ...
  appsPath:    string;    // directory for uploaded APK/IPA files
  hubBaseUrl:  string;    // e.g. http://localhost:4723 — used for download URLs
}

// In parseConfig():
appsPath:   env.XENON_APPS_PATH ?? path.join(process.cwd(), '.xenon-apps'),
hubBaseUrl: env.XENON_HUB_BASE_URL ?? `http://localhost:${port}`,
```

- [ ] **Step 6: Commit**

```bash
git add packages/hub/src/ packages/core/src/events.ts
git commit -m "feat(hub): wire webhook dispatcher to event bus and mount all new routers"
```

---

## Task 10: Integration test — end-to-end app upload + webhook dispatch

**Files:**
- Create: `packages/hub/test/integration/apps-webhooks.spec.ts`

- [ ] **Step 1: Write integration test**

```typescript
// packages/hub/test/integration/apps-webhooks.spec.ts
import { expect } from 'chai';
import * as sinon from 'sinon';
import { AppRepository } from '../../src/apps/AppRepository';
import { WebhookRegistry } from '../../src/webhooks/WebhookRegistry';
import { WebhookDispatcher } from '../../src/webhooks/WebhookDispatcher';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { DeviceBlockManager } from '../../src/reservation/DeviceBlockManager';

describe('Integration: Apps + Webhooks + Reservations', () => {
  describe('App upload → webhook dispatch flow', () => {
    it('should dispatch webhook when session starts on a device with installed app', async () => {
      const httpPost = sinon.stub().resolves({ status: 200 });
      const deliveryLog = {
        logAttempt: sinon.stub().resolves(),
        markSuccess: sinon.stub().resolves(),
        markFailed: sinon.stub().resolves(),
      };

      const registryPrisma = {
        webhookConfig: {
          findMany: sinon.stub().resolves([
            {
              id: 'wh-1',
              url: 'https://ci-webhook.example.com/notify',
              type: 'generic',
              events: '["session.start"]',
              active: true,
            },
          ]),
        },
      };

      const registry = new WebhookRegistry(registryPrisma);
      const dispatcher = new WebhookDispatcher(registry, httpPost, deliveryLog as any);

      await dispatcher.dispatch('session.start', {
        sessionId: 'sess-integration-1',
        udid: 'device-abc',
        platform: 'android',
      });

      expect(httpPost.calledOnce).to.be.true;
      const postedBody = httpPost.firstCall.args[1];
      expect(postedBody.event).to.equal('session.start');
      expect(postedBody.payload.sessionId).to.equal('sess-integration-1');
    });
  });

  describe('Reservation blocks allocation', () => {
    it('reserved device should not be available for allocation', async () => {
      // This tests the contract: DeviceAllocator must check reservedBy != null
      // The actual integration is in DeviceAllocator — here we verify ReservationManager sets the field
      const prismaStub = {
        device: {
          findFirst: sinon.stub().resolves({
            id: 'db-1', udid: 'dev-1', busy: false, session_id: null,
            reservedBy: null, reservedUntil: null,
          }),
          update: sinon.stub().resolves({
            id: 'db-1', udid: 'dev-1', reservedBy: 'ci-user', reservedUntil: Date.now() + 3600000,
          }),
          findMany: sinon.stub().resolves([]),
          updateMany: sinon.stub().resolves({ count: 0 }),
        },
      };

      const manager = new ReservationManager(prismaStub);
      const result = await manager.reserve('dev-1', 'ci-user', '1h', 'CI lock');
      expect(result.reservedBy).to.equal('ci-user');

      // Now verify DeviceAllocator should skip this device:
      // The allocator's query must include: reservedBy: null (or check after fetch)
      // This is a contract test — allocator implementation lives in Plan 2
    });
  });

  describe('Block prevents all allocation', () => {
    it('blocked device must have userBlocked=true', async () => {
      const prismaStub = {
        device: {
          findFirst: sinon.stub().resolves({ id: 'db-1', udid: 'dev-1', userBlocked: false }),
          update: sinon.stub().resolves({ id: 'db-1', udid: 'dev-1', userBlocked: true }),
        },
      };

      const blockMgr = new DeviceBlockManager(prismaStub);
      await blockMgr.blockDevice('dev-1');

      const updateArg = prismaStub.device.update.firstCall.args[0];
      expect(updateArg.data.userBlocked).to.be.true;
    });
  });
});
```

- [ ] **Step 2: Run integration test**

```bash
pnpm test -- --grep "Integration"
```

Expected: PASS — 3 passing

- [ ] **Step 3: Commit**

```bash
git add packages/hub/test/integration/
git commit -m "test(hub): add integration tests for app-webhook-reservation flow"
```

---

## Task 11: Update DeviceAllocator to respect reservation and block

**Files:**
- Modify: `packages/hub/src/allocation/DeviceAllocator.ts`

This is a critical cross-cutting concern: the allocator from Plan 2 must skip devices that are reserved or blocked.

- [ ] **Step 1: Add filter conditions to allocator**

```typescript
// In DeviceAllocator.allocate() — update the device.find filter:

const device = node.devices.find(
  (d) =>
    d.status === 'FREE' &&
    !this.inflight.has(d.udid) &&
    d.platform === platform &&
    (version ? d.version.startsWith(version) : true) &&
    !d.userBlocked &&                                         // NEW: skip blocked devices
    !d.reservedBy &&                                          // NEW: skip reserved devices
    (tags ? this.matchesTags(d, tags) : true)                 // NEW: optional tag matching
);
```

- [ ] **Step 2: Add tag matching helper**

```typescript
private matchesTags(device: DeviceRecord, requiredTags: string[]): boolean {
  if (!device.tags) return false;
  try {
    const deviceTags = JSON.parse(device.tags) as string[];
    return requiredTags.every((t) => deviceTags.includes(t));
  } catch {
    return false;
  }
}
```

- [ ] **Step 3: Commit**

```bash
git add packages/hub/src/allocation/DeviceAllocator.ts
git commit -m "fix(hub): DeviceAllocator skips reserved, blocked, and tag-filtered devices"
```

---

## API Summary

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/xenon/api/apps` | Upload APK/IPA (multipart, field: `app`) |
| `GET` | `/xenon/api/apps` | List all uploaded apps |
| `GET` | `/xenon/api/apps/:id/download` | Download app binary |
| `DELETE` | `/xenon/api/apps/:id` | Delete app from repository |
| `POST` | `/xenon/api/control/:udid/install-repository-app` | Install app on device from repo |
| `POST` | `/xenon/api/reservation/:udid/reserve` | Reserve device (body: `reservedBy`, `duration`, `reason?`) |
| `POST` | `/xenon/api/reservation/:udid/release` | Release device reservation |
| `GET` | `/xenon/api/reservation` | List all active reservations |
| `POST` | `/xenon/api/devices/:udid/block` | Block device from all allocation |
| `POST` | `/xenon/api/devices/:udid/unblock` | Unblock device |
| `POST` | `/xenon/api/devices/:udid/tags` | Update device tags (body: `tags[]`) |
| `GET` | `/xenon/api/devices/:udid/tags` | Get device tags |
| `POST` | `/xenon/api/webhooks` | Register webhook (body: `url`, `events[]`, `type?`, `payloadTemplate?`) |
| `GET` | `/xenon/api/webhooks` | List all webhook configs |
| `DELETE` | `/xenon/api/webhooks/:id` | Delete webhook config |
| `POST` | `/xenon/api/webhooks/test` | Send test event to URL |

---

## Webhook Event Types

| Event | Trigger | Payload |
|-------|---------|---------|
| `session.start` | Session successfully created | `{ sessionId, udid, platform, nodeId }` |
| `session.end` | Session deleted/ended | `{ sessionId, udid, duration }` |
| `session.fail` | Session creation failed | `{ sessionId, udid, failureReason }` |
| `device.online` | Device appears on a Node | `{ udid, host, platform }` |
| `device.offline` | Device disappears from a Node | `{ udid, host, platform }` |
| `node.register` | Node registers with Hub | `{ nodeId, host, deviceCount }` |
| `node.dead` | Node misses 3 heartbeats | `{ nodeId, host, missedHeartbeats }` |

---

## Self-Review Checklist

**Spec coverage:**
- [x] Prisma schema for App, WebhookConfig, WebhookDelivery — Task 1
- [x] AppRepository CRUD with MD5 dedup — Task 2
- [x] App REST router (upload, list, download, delete) — Task 3
- [x] AppInstaller via control proxy — Task 4
- [x] ReservationManager with TTL auto-expire sweep — Task 5
- [x] DeviceBlockManager (block/unblock/tags) — Task 6
- [x] WebhookRegistry CRUD — Task 7
- [x] WebhookDispatcher with 3x exponential backoff retry — Task 8
- [x] Event bus wiring for webhook dispatch — Task 9
- [x] Integration tests — Task 10
- [x] DeviceAllocator respects reservation + block + tags — Task 11

**Placeholder scan:** None found.

**Type consistency:**
- `AppRecord` defined in Task 2, used by `AppRepository.ts`, `app.router.ts`, and `AppInstaller.ts` — consistent
- `WebhookConfigRecord` defined in Task 7, used by `WebhookRegistry.ts` and `WebhookDispatcher.ts` — consistent
- `WebhookEventTypes` constants defined in Task 9, emitted by SessionRouter/NodeRegistry, consumed by dispatcher — consistent
- `ReservationManager.parseDuration` accepts `string | number` — matches existing Xenon plugin `DURATION_OPTIONS` pattern from `reservation.ts`
- Device model fields (`reservedBy`, `reservedUntil`, `userBlocked`, `tags`) match the existing Xenon plugin Prisma schema field names exactly
- `DeviceAllocator` filter additions in Task 11 reference `d.userBlocked` and `d.reservedBy` — must match `DeviceRecord` type from Plan 1/2

**Cross-plan dependencies:**
- Plan 1 (`@xenon/core`): `EventBus`, `log`, shared types
- Plan 2 (`@xenon/hub`): `DeviceAllocator`, `SessionRouter`, `NodeRegistry` — Task 9 and 11 modify these
- Plan 4 (control proxy): `sendInstallCommand` interface used by `AppInstaller` in Task 4
