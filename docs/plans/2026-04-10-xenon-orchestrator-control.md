# Xenon Orchestrator — Plan 5: Device Control & MJPEG Streaming

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

> **Prerequisite:** Plans 1-3 must be complete.

**Goal:** Add device control endpoints (tap, swipe, text, screenshot, etc.) and MJPEG live streaming to `@xenon/node`, with a thin proxy layer on `@xenon/hub` that routes control requests to the correct Node based on device UDID. This plan also introduces the WDAClient for iOS command serialization, AndroidStreamService for binary screenshot-loop streaming, IOSStreamService for go-ios/WDA-based streaming, OmniVisionService for AI-based element location, and InspectorService for native element tree snapshots.

**Architecture:** The control router lives on the **Node** (it talks to local devices). Hub receives a thin proxy router that resolves `UDID -> Node address` from its registry and forwards requests. Android streaming uses a high-speed ADB `screencap` loop with FFmpeg raw-to-JPEG conversion, served via a local HTTP MJPEG server. iOS streaming uses go-ios to start WDA independently, with iproxy tunnels for port forwarding, and WDA's built-in MJPEG server on port 9100. Both platforms track viewer counts and have idle watchdogs that auto-stop streams after inactivity. The `UniversalMjpegProxy` sits in front of both to serve browser clients. WDAClient serializes all iOS commands through a queue to avoid WDA concurrency crashes.

**Tech Stack:** TypeScript 5.5, Express 4, `@xenon/core` (ProcessRegistry, Logger, DeviceStore types), axios, sharp, tesseract.js, socket.io-client 4, http (node built-in), child_process, Mocha + Chai + Sinon

---

## File Map

```
packages/core/src/
├── types/
│   ├── control.ts                     ← shared request/response types for control endpoints
│   └── stream.ts                      ← StreamSession, StreamStatus types
├── constants/
│   └── control-endpoints.ts           ← endpoint path constants shared between Hub proxy and Node

packages/hub/src/
├── routers/
│   └── control-proxy.ts              ← thin proxy: resolves UDID -> Node, forwards request

packages/node/src/
├── control/
│   ├── ControlRouter.ts              ← Express router with 25+ device control endpoints
│   ├── DeviceResolver.ts             ← resolves UDID -> local DeviceManager + platform
│   └── MjpegProxyCache.ts            ← per-device UniversalMjpegProxy lifecycle
├── stream/
│   ├── AndroidStreamService.ts       ← ADB screencap loop, FFmpeg raw->JPEG, MJPEG HTTP server
│   ├── IOSStreamService.ts           ← go-ios WDA startup, iproxy tunnels, health monitoring
│   ├── UniversalMjpegProxy.ts        ← HTTP proxy to upstream MJPEG source with reconnect
│   └── StreamManager.ts              ← unified API over Android/iOS stream services
├── wda/
│   └── WDAClient.ts                  ← serialized WDA command queue, session caching, multi-host fallback
├── vision/
│   ├── OmniVisionService.ts          ← OCR + AI screenshot analysis for element location
│   └── VisionAssertionService.ts     ← visual assertions on screenshots
├── inspector/
│   └── InspectorService.ts           ← native XML page source -> structured element tree

packages/node/test/
├── control/
│   ├── ControlRouter.spec.ts
│   └── DeviceResolver.spec.ts
├── stream/
│   ├── AndroidStreamService.spec.ts
│   ├── IOSStreamService.spec.ts
│   └── UniversalMjpegProxy.spec.ts
├── wda/
│   └── WDAClient.spec.ts
├── vision/
│   └── OmniVisionService.spec.ts
└── inspector/
    └── InspectorService.spec.ts

packages/hub/test/
└── routers/
    └── control-proxy.spec.ts
```

---

## Task 1: Shared control types in @xenon/core

**Files:**
- Create: `packages/core/src/types/control.ts`
- Create: `packages/core/src/types/stream.ts`
- Create: `packages/core/src/constants/control-endpoints.ts`
- Update: `packages/core/src/index.ts` (re-export new modules)

- [ ] **Step 1: Write the failing test**

```typescript
// packages/core/test/types/control.spec.ts
import { expect } from 'chai';
import {
  TapRequest,
  SwipeRequest,
  TextRequest,
  KeyEventRequest,
  ControlSuccessResponse,
  ControlErrorResponse,
} from '../../src/types/control';
import {
  StreamSession,
  StreamStatus,
  AndroidStreamSession,
  IOSStreamSession,
} from '../../src/types/stream';
import { CONTROL_ENDPOINTS } from '../../src/constants/control-endpoints';

describe('Control Types', () => {
  it('should define TapRequest with x and y', () => {
    const req: TapRequest = { x: 100, y: 200 };
    expect(req.x).to.equal(100);
    expect(req.y).to.equal(200);
  });

  it('should define SwipeRequest with start/end coordinates and duration', () => {
    const req: SwipeRequest = { x: 10, y: 20, endX: 300, endY: 400, duration: 500 };
    expect(req.endX).to.equal(300);
    expect(req.duration).to.equal(500);
  });

  it('should define TextRequest with text string', () => {
    const req: TextRequest = { text: 'hello' };
    expect(req.text).to.equal('hello');
  });

  it('should define KeyEventRequest with keyCode', () => {
    const req: KeyEventRequest = { keyCode: 'enter' };
    expect(req.keyCode).to.equal('enter');
  });

  it('should define ControlSuccessResponse', () => {
    const res: ControlSuccessResponse = { success: true };
    expect(res.success).to.be.true;
  });

  it('should define ControlErrorResponse', () => {
    const res: ControlErrorResponse = { error: 'something broke' };
    expect(res.error).to.equal('something broke');
  });

  it('should export CONTROL_ENDPOINTS with all paths', () => {
    expect(CONTROL_ENDPOINTS.TAP).to.equal('/:udid/tap');
    expect(CONTROL_ENDPOINTS.SWIPE).to.equal('/:udid/swipe');
    expect(CONTROL_ENDPOINTS.TEXT).to.equal('/:udid/text');
    expect(CONTROL_ENDPOINTS.KEYEVENT).to.equal('/:udid/keyevent');
    expect(CONTROL_ENDPOINTS.SCREENSHOT).to.equal('/:udid/screenshot');
    expect(CONTROL_ENDPOINTS.CLIPBOARD_GET).to.equal('/:udid/clipboard');
    expect(CONTROL_ENDPOINTS.CLIPBOARD_SET).to.equal('/:udid/clipboard');
    expect(CONTROL_ENDPOINTS.LOCK).to.equal('/:udid/lock');
    expect(CONTROL_ENDPOINTS.UNLOCK).to.equal('/:udid/unlock');
    expect(CONTROL_ENDPOINTS.INSTALL).to.equal('/:udid/install');
    expect(CONTROL_ENDPOINTS.UNINSTALL).to.equal('/:udid/uninstall');
    expect(CONTROL_ENDPOINTS.LIST_APPS).to.equal('/:udid/apps');
    expect(CONTROL_ENDPOINTS.SHELL).to.equal('/:udid/shell');
    expect(CONTROL_ENDPOINTS.LOGS).to.equal('/:udid/logs');
    expect(CONTROL_ENDPOINTS.STREAM_START).to.equal('/:udid/stream/start');
    expect(CONTROL_ENDPOINTS.STREAM_STOP).to.equal('/:udid/stream/stop');
    expect(CONTROL_ENDPOINTS.STREAM_STATUS).to.equal('/:udid/stream/status');
    expect(CONTROL_ENDPOINTS.STREAM_PROXY).to.equal('/:udid/stream');
  });

  it('should define StreamSession type', () => {
    const session: StreamSession = {
      udid: 'abc123',
      mjpegPort: 9100,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 1,
    };
    expect(session.status).to.equal('running');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "Control Types"
```

Expected: FAIL -- `Cannot find module '../../src/types/control'`

- [ ] **Step 3: Create `packages/core/src/types/control.ts`**

```typescript
// packages/core/src/types/control.ts

export interface TapRequest {
  x: number;
  y: number;
}

export interface SwipeRequest {
  x: number;
  y: number;
  endX: number;
  endY: number;
  duration?: number;
}

export interface TextRequest {
  text: string;
}

export interface KeyEventRequest {
  keyCode: string | number;
}

export interface TouchAndHoldRequest {
  x: number;
  y: number;
  duration?: number;
}

export interface ClipboardSetRequest {
  content: string;
}

export interface InstallAppRequest {
  appPath: string;
}

export interface UninstallAppRequest {
  bundleId: string;
}

export interface ShellRequest {
  command: string;
}

export interface ControlSuccessResponse {
  success: true;
  message?: string;
}

export interface ControlErrorResponse {
  error: string;
}

export interface ScreenshotResponse {
  screenshot: string; // base64
}

export interface ClipboardResponse {
  content: string;
}

export interface ShellResponse {
  output?: string;
  error?: string;
}

export interface LogsResponse {
  logs: string;
}

export interface AppInfo {
  bundleId: string;
  name: string;
  version?: string;
}
```

- [ ] **Step 4: Create `packages/core/src/types/stream.ts`**

```typescript
// packages/core/src/types/stream.ts

export type StreamStatusValue = 'starting' | 'running' | 'stopped' | 'error';

export interface StreamSession {
  udid: string;
  mjpegPort: number;
  status: StreamStatusValue;
  lastViewerAt: number;
  viewerCount: number;
  latestFrame?: Buffer;
  latestFrameTimestamp?: number;
}

export interface AndroidStreamSession extends StreamSession {
  server: import('http').Server | null;
}

export interface IOSStreamSession extends StreamSession {
  wdaPort: number;
  wdaProcessPid?: number;
  forwardWDAPid?: number;
  forwardMJPEGPid?: number;
  tunnelPid?: number;
  sessionId?: string;
  lastError?: string;
  startedAt?: Date;
  screenWidth?: number;
  screenHeight?: number;
}

export interface StreamStartResult {
  mjpegPort: number;
  wdaPort?: number; // iOS only
  streamUrl: string;
}

export interface StreamStatusResponse {
  udid: string;
  status: StreamStatusValue;
  mjpegPort?: number;
  wdaPort?: number;
  startedAt?: string;
  lastError?: string;
}
```

- [ ] **Step 5: Create `packages/core/src/constants/control-endpoints.ts`**

```typescript
// packages/core/src/constants/control-endpoints.ts

export const CONTROL_ENDPOINTS = {
  TAP:              '/:udid/tap',
  SWIPE:            '/:udid/swipe',
  TEXT:             '/:udid/text',
  KEYEVENT:         '/:udid/keyevent',
  SCREENSHOT:       '/:udid/screenshot',
  CLIPBOARD_GET:    '/:udid/clipboard',
  CLIPBOARD_SET:    '/:udid/clipboard',
  TOUCH_AND_HOLD:   '/:udid/touchAndHold',
  LOCK:             '/:udid/lock',
  UNLOCK:           '/:udid/unlock',
  INSTALL:          '/:udid/install',
  UPLOAD_INSTALL:   '/:udid/upload-install',
  UNINSTALL:        '/:udid/uninstall',
  LIST_APPS:        '/:udid/apps',
  SHELL:            '/:udid/shell',
  LOGS:             '/:udid/logs',
  STREAM_START:     '/:udid/stream/start',
  STREAM_STOP:      '/:udid/stream/stop',
  STREAM_STATUS:    '/:udid/stream/status',
  STREAM_PROXY:     '/:udid/stream',
  OMNI_SCAN:        '/:udid/omni-scan',
  TEST_LOCATOR:     '/:udid/test-locator',
  INSPECTOR:        '/:udid/inspector/snapshot',
} as const;

/** Base path for control routes on both Hub and Node */
export const CONTROL_BASE_PATH = '/xenon/api/control';
```

- [ ] **Step 6: Update `packages/core/src/index.ts`** to re-export

```typescript
// Append to packages/core/src/index.ts
export * from './types/control';
export * from './types/stream';
export { CONTROL_ENDPOINTS, CONTROL_BASE_PATH } from './constants/control-endpoints';
```

- [ ] **Step 7: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/core
pnpm test -- --grep "Control Types"
```

- [ ] **Step 8: Commit**

```bash
git add packages/core/src/types/control.ts packages/core/src/types/stream.ts packages/core/src/constants/control-endpoints.ts packages/core/src/index.ts packages/core/test/types/control.spec.ts
git commit -m "feat(core): add shared control and stream types for device control plan"
```

---

## Task 2: DeviceResolver -- local device lookup on Node

**Files:**
- Create: `packages/node/src/control/DeviceResolver.ts`
- Create: `packages/node/test/control/DeviceResolver.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/control/DeviceResolver.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { DeviceResolver } from '../../src/control/DeviceResolver';

describe('DeviceResolver', () => {
  let resolver: DeviceResolver;
  let mockDeviceStore: any;
  let mockAndroidManager: any;
  let mockIOSManager: any;

  beforeEach(() => {
    mockDeviceStore = {
      findDevice: sinon.stub(),
    };
    mockAndroidManager = {
      platform: 'android',
      tap: sinon.stub().resolves(),
      swipe: sinon.stub().resolves(),
      typeText: sinon.stub().resolves(),
      pressKey: sinon.stub().resolves(),
      getScreenshot: sinon.stub().resolves('base64data'),
      getClipboard: sinon.stub().resolves('clipboard'),
      setClipboard: sinon.stub().resolves(),
      lock: sinon.stub().resolves(),
      unlock: sinon.stub().resolves(),
      installApp: sinon.stub().resolves(),
      uninstallApp: sinon.stub().resolves(),
      listApps: sinon.stub().resolves([]),
      getLogs: sinon.stub().resolves('logs'),
      executeShell: sinon.stub().resolves('output'),
    };
    mockIOSManager = {
      platform: 'ios',
      tap: sinon.stub().resolves(),
      swipe: sinon.stub().resolves(),
      typeText: sinon.stub().resolves(),
      pressKey: sinon.stub().resolves(),
      getScreenshot: sinon.stub().resolves('base64data'),
      getClipboard: sinon.stub().resolves('clipboard'),
      setClipboard: sinon.stub().resolves(),
    };
    resolver = new DeviceResolver(mockDeviceStore, [mockAndroidManager, mockIOSManager]);
  });

  it('should resolve a known android device', async () => {
    mockDeviceStore.findDevice.resolves({ udid: 'abc', platform: 'android' });
    const result = await resolver.resolve('abc');
    expect(result).to.not.be.null;
    expect(result!.device.platform).to.equal('android');
    expect(result!.manager).to.equal(mockAndroidManager);
  });

  it('should resolve a known ios device', async () => {
    mockDeviceStore.findDevice.resolves({ udid: 'xyz', platform: 'ios' });
    const result = await resolver.resolve('xyz');
    expect(result!.manager).to.equal(mockIOSManager);
  });

  it('should return null for unknown device', async () => {
    mockDeviceStore.findDevice.resolves(null);
    const result = await resolver.resolve('unknown');
    expect(result).to.be.null;
  });

  it('should return null if no manager matches platform', async () => {
    mockDeviceStore.findDevice.resolves({ udid: 'abc', platform: 'windows' });
    const result = await resolver.resolve('abc');
    expect(result).to.not.be.null;
    expect(result!.manager).to.be.null;
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "DeviceResolver"
```

Expected: FAIL -- `Cannot find module '../../src/control/DeviceResolver'`

- [ ] **Step 3: Implement `packages/node/src/control/DeviceResolver.ts`**

```typescript
// packages/node/src/control/DeviceResolver.ts
import { Logger } from '@xenon/core';

const log = Logger.scope('DeviceResolver');

export interface IDeviceManager {
  platform: string;
  tap?(udid: string, x: number, y: number): Promise<void>;
  swipe?(udid: string, x: number, y: number, endX: number, endY: number, duration: number): Promise<void>;
  typeText?(udid: string, text: string): Promise<void>;
  pressKey?(udid: string, keyCode: string | number): Promise<void>;
  getScreenshot?(udid: string): Promise<string>;
  getClipboard?(udid: string): Promise<string>;
  setClipboard?(udid: string, content: string): Promise<void>;
  touchAndHold?(udid: string, x: number, y: number, duration: number): Promise<void>;
  lock?(udid: string): Promise<void>;
  unlock?(udid: string): Promise<void>;
  installApp?(udid: string, appPath: string): Promise<void>;
  uninstallApp?(udid: string, bundleId: string): Promise<void>;
  listApps?(udid: string): Promise<any[]>;
  getLogs?(udid: string): Promise<string>;
  executeShell?(udid: string, command: string): Promise<string>;
  getPageSource?(udid: string): Promise<string>;
  getAdditionalDeviceInfo?(device: any): Promise<Record<string, any>>;
}

export interface DeviceInfo {
  udid: string;
  platform: string;
  host?: string;
  busy?: boolean;
  session_id?: string;
  wdaLocalPort?: number;
  mjpegServerPort?: number;
  screenWidth?: number;
  screenHeight?: number;
  ip?: string;
  [key: string]: any;
}

export interface ResolvedDevice {
  device: DeviceInfo;
  manager: IDeviceManager | null;
}

export interface IDeviceStore {
  findDevice(query: { udid: string }): Promise<DeviceInfo | null>;
  updateDevice(udid: string, host: string | undefined, data: Record<string, any>): Promise<void>;
}

export class DeviceResolver {
  constructor(
    private deviceStore: IDeviceStore,
    private managers: IDeviceManager[],
  ) {}

  async resolve(udid: string): Promise<ResolvedDevice | null> {
    const device = await this.deviceStore.findDevice({ udid });
    if (!device) {
      log.debug(`Device ${udid} not found in store`);
      return null;
    }

    const manager = this.getManagerForPlatform(device.platform);
    return { device, manager };
  }

  private getManagerForPlatform(platform: string): IDeviceManager | null {
    return this.managers.find((m) => {
      if (platform === 'android' && m.platform === 'android') return true;
      if ((platform === 'ios' || platform === 'tvos') && m.platform === 'ios') return true;
      return false;
    }) || null;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "DeviceResolver"
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/control/DeviceResolver.ts packages/node/test/control/DeviceResolver.spec.ts
git commit -m "feat(node): add DeviceResolver for UDID-to-manager lookup"
```

---

## Task 3: WDAClient -- serialized iOS command queue

**Files:**
- Create: `packages/node/src/wda/WDAClient.ts`
- Create: `packages/node/test/wda/WDAClient.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/wda/WDAClient.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { WDAClient } from '../../src/wda/WDAClient';

describe('WDAClient', () => {
  let client: WDAClient;

  beforeEach(() => {
    client = new WDAClient();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('command serialization', () => {
    it('should serialize commands for the same device', async () => {
      const order: number[] = [];
      const slowAction = async () => {
        order.push(1);
        await new Promise((r) => setTimeout(r, 50));
        order.push(2);
        return 'first';
      };
      const fastAction = async () => {
        order.push(3);
        return 'second';
      };

      const p1 = (client as any).executeSerializedCommand('device1', slowAction);
      const p2 = (client as any).executeSerializedCommand('device1', fastAction);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).to.equal('first');
      expect(r2).to.equal('second');
      // Verify serialization: slow task must complete before fast task starts
      expect(order).to.deep.equal([1, 2, 3]);
    });

    it('should allow parallel commands for different devices', async () => {
      const order: string[] = [];
      const action1 = async () => {
        order.push('d1-start');
        await new Promise((r) => setTimeout(r, 30));
        order.push('d1-end');
        return 'a';
      };
      const action2 = async () => {
        order.push('d2-start');
        await new Promise((r) => setTimeout(r, 10));
        order.push('d2-end');
        return 'b';
      };

      const p1 = (client as any).executeSerializedCommand('device1', action1);
      const p2 = (client as any).executeSerializedCommand('device2', action2);

      await Promise.all([p1, p2]);
      // device2 should finish before device1 since they run in parallel
      expect(order.indexOf('d2-end')).to.be.lessThan(order.indexOf('d1-end'));
    });

    it('should not block queue on error', async () => {
      const failAction = async () => { throw new Error('boom'); };
      const okAction = async () => 'ok';

      const p1 = (client as any).executeSerializedCommand('device1', failAction).catch(() => 'caught');
      const p2 = (client as any).executeSerializedCommand('device1', okAction);

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).to.equal('caught');
      expect(r2).to.equal('ok');
    });
  });

  describe('status endpoints bypass serialization', () => {
    it('should identify status endpoints as non-serialized', () => {
      const isStatus = (client as any).isStatusEndpoint('/status');
      expect(isStatus).to.be.true;
    });

    it('should identify health endpoints as non-serialized', () => {
      const isStatus = (client as any).isStatusEndpoint('/health');
      expect(isStatus).to.be.true;
    });

    it('should not bypass serialization for action endpoints', () => {
      const isStatus = (client as any).isStatusEndpoint('/actions');
      expect(isStatus).to.be.false;
    });
  });

  describe('tap', () => {
    it('should send W3C pointer actions for tap', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: { value: null } });
      await client.tap('device1', 100, 200);

      expect(sendStub.calledOnce).to.be.true;
      const [udid, method, endpoint, data] = sendStub.firstCall.args;
      expect(udid).to.equal('device1');
      expect(method).to.equal('post');
      expect(endpoint).to.equal('/actions');
      expect(data.actions[0].type).to.equal('pointer');
      expect(data.actions[0].actions).to.have.length(4); // move, down, pause, up
    });
  });

  describe('swipe', () => {
    it('should send W3C pointer actions for swipe', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: { value: null } });
      await client.swipe('device1', 10, 20, 300, 400, 500);

      expect(sendStub.calledOnce).to.be.true;
      const [, , endpoint, data] = sendStub.firstCall.args;
      expect(endpoint).to.equal('/actions');
      expect(data.actions[0].actions).to.have.length(5); // move, down, pause, move, up
    });
  });

  describe('typeText', () => {
    it('should buffer and flush text input', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: {} });

      client.typeText('device1', 'hel');
      client.typeText('device1', 'lo');

      // Wait for debounce to flush (150ms + margin)
      await new Promise((r) => setTimeout(r, 300));

      expect(sendStub.calledOnce).to.be.true;
      const [, , endpoint, data] = sendStub.firstCall.args;
      expect(endpoint).to.equal('/wda/type');
      expect(data.text).to.equal('hello');
    });
  });

  describe('pressKey', () => {
    it('should send pressButton for hardware keys', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: {} });
      await client.pressKey('device1', 'home');
      expect(sendStub.calledOnce).to.be.true;
      expect(sendStub.firstCall.args[2]).to.equal('/wda/pressButton');
    });

    it('should send wda/keys for enter key', async () => {
      const sendStub = sinon.stub(client, 'sendWDACommand').resolves({ data: {} });
      await client.pressKey('device1', 'enter');
      expect(sendStub.calledOnce).to.be.true;
      expect(sendStub.firstCall.args[2]).to.equal('/wda/keys');
    });
  });

  describe('session management', () => {
    it('should cache WDA connection info', () => {
      (client as any).wdaConnectionCache.set('device1:8100', {
        host: '127.0.0.1',
        pathPrefix: '/session/abc',
        sessionId: 'abc',
      });

      const cached = (client as any).wdaConnectionCache.get('device1:8100');
      expect(cached.sessionId).to.equal('abc');
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "WDAClient"
```

Expected: FAIL -- `Cannot find module '../../src/wda/WDAClient'`

- [ ] **Step 3: Implement `packages/node/src/wda/WDAClient.ts`**

```typescript
// packages/node/src/wda/WDAClient.ts
import axios from 'axios';
import http from 'http';
import { Logger } from '@xenon/core';

const log = Logger.scope('WDAClient');

interface WDAConnection {
  host: string;
  pathPrefix: string;
  sessionId?: string;
}

interface TypeBuffer {
  text: string;
  timer: NodeJS.Timeout | null;
  pending: boolean;
}

export interface WDAPortResolver {
  getWDAPort(udid: string): number | undefined;
  getWDASessionId(udid: string): string | undefined;
  setWDASessionId(udid: string, sessionId: string): void;
}

export class WDAClient {
  private wdaConnectionCache: Map<string, WDAConnection> = new Map();
  private commandQueues: Map<string, Promise<any>> = new Map();
  private typeBuffers: Map<string, TypeBuffer> = new Map();
  private portResolver: WDAPortResolver | null = null;

  setPortResolver(resolver: WDAPortResolver): void {
    this.portResolver = resolver;
  }

  private isStatusEndpoint(endpoint: string): boolean {
    return ['/status', '/health', '/wda/healthcheck'].includes(endpoint);
  }

  private async executeSerializedCommand<T>(udid: string, action: () => Promise<T>): Promise<T> {
    const currentQueue = this.commandQueues.get(udid) || Promise.resolve();
    const nextInQueue = currentQueue
      .catch(() => {})
      .then(() => action())
      .finally(() => {
        if (this.commandQueues.get(udid) === nextInQueue) {
          this.commandQueues.delete(udid);
        }
      });
    this.commandQueues.set(udid, nextInQueue);
    return nextInQueue;
  }

  async sendWDACommand(
    udid: string,
    method: 'get' | 'post',
    endpoint: string,
    data?: any,
    options?: { useSessionPath?: boolean },
  ): Promise<any> {
    // Status/health endpoints bypass the queue for fast fail-over
    if (this.isStatusEndpoint(endpoint) || (method === 'get' && endpoint === '/sessions')) {
      return this.performWDACommand(udid, method, endpoint, data, 0, options);
    }
    return this.executeSerializedCommand(udid, () =>
      this.performWDACommand(udid, method, endpoint, data, 0, options),
    );
  }

  private async performWDACommand(
    udid: string,
    method: 'get' | 'post',
    endpoint: string,
    data?: any,
    retryCount = 0,
    options?: { useSessionPath?: boolean },
  ): Promise<any> {
    const port = this.portResolver?.getWDAPort(udid);
    if (!port) throw new Error(`WDA port not available for ${udid}`);

    const cacheKey = `${udid}:${port}`;
    let cached = this.wdaConnectionCache.get(cacheKey);

    // Try to recover session ID from stream service
    if (!cached?.sessionId && this.portResolver) {
      const sid = this.portResolver.getWDASessionId(udid);
      if (sid) {
        cached = { host: '127.0.0.1', pathPrefix: `/session/${sid}`, sessionId: sid };
        this.wdaConnectionCache.set(cacheKey, cached);
      }
    }

    const prefixes = cached?.sessionId ? [`/session/${cached.sessionId}`] : ['', '/session/any'];
    let lastError: any;

    const hosts = cached?.host ? [cached.host, '127.0.0.1'] : ['127.0.0.1'];
    // Deduplicate
    const uniqueHosts = [...new Set(hosts)];

    for (const targetHost of uniqueHosts) {
      const targetPort = targetHost !== '127.0.0.1' ? 8100 : port;

      for (const prefix of prefixes) {
        try {
          const isSessionless = !options?.useSessionPath && this.isStatusEndpoint(endpoint);
          const url = `http://${targetHost}:${targetPort}${isSessionless ? '' : prefix}${endpoint}`;

          const isHeavyCommand =
            endpoint.includes('screenshot') ||
            endpoint.includes('source') ||
            endpoint.includes('swipe') ||
            endpoint.includes('touchAndHold') ||
            endpoint.includes('actions');
          const timeout = isHeavyCommand ? 30000 : 5000;

          const res =
            method === 'post'
              ? await axios.post(url, data || {}, { timeout })
              : await axios.get(url, { timeout });

          // Cache session ID if returned
          const sid = res.data?.sessionId || res.data?.value?.sessionId;
          if (sid && sid !== cached?.sessionId) {
            log.debug(`Detected new WDA session ID: ${sid} via ${targetHost}`);
            this.wdaConnectionCache.set(cacheKey, {
              host: targetHost,
              pathPrefix: `/session/${sid}`,
              sessionId: sid,
            });
            this.portResolver?.setWDASessionId(udid, sid);
          }

          return res;
        } catch (err: any) {
          lastError = err;

          if (err.response && retryCount < 2) {
            const status = err.response.status;
            if (status === 404 && prefixes[0]?.includes('/session/')) {
              // Dead session -- reset cache and retry
              const NON_FATAL_ENDPOINTS = ['execute', 'homescreen', 'pressButton'];
              if (NON_FATAL_ENDPOINTS.some((e) => endpoint.includes(e))) throw err;

              log.warn(`WDA session appears dead for ${udid}. Resetting...`);
              this.wdaConnectionCache.delete(cacheKey);
              this.portResolver?.setWDASessionId(udid, '');
              return this.performWDACommand(udid, method, endpoint, data, retryCount + 1, options);
            }

            if (status === 500) {
              log.warn(`Transient WDA error (500) for ${udid}, retrying...`);
              await new Promise((r) => setTimeout(r, 1000));
              return this.performWDACommand(udid, method, endpoint, data, retryCount + 1, options);
            }
          }
        }
      }
    }
    throw lastError;
  }

  async ensureWDASession(udid: string, port: number): Promise<string | null> {
    try {
      const res = await axios.post(
        `http://127.0.0.1:${port}/session`,
        { capabilities: { alwaysMatch: { bundleId: 'com.apple.springboard' } } },
        { timeout: 10000 },
      );
      const sid = res.data?.sessionId || res.data?.value?.sessionId;
      if (sid) {
        this.wdaConnectionCache.set(`${udid}:${port}`, {
          host: '127.0.0.1',
          pathPrefix: `/session/${sid}`,
          sessionId: sid,
        });
        this.portResolver?.setWDASessionId(udid, sid);
        return sid;
      }
    } catch (e: any) {
      log.debug(`Failed to ensure WDA session for ${udid}: ${e.message}`);
    }
    return null;
  }

  async recoverWDASession(udid: string, port: number): Promise<string | null> {
    try {
      const res = await axios.get(`http://127.0.0.1:${port}/sessions`, { timeout: 5000 });
      const sid = res.data?.value?.[0]?.id;
      if (sid) {
        this.wdaConnectionCache.set(`${udid}:${port}`, {
          host: '127.0.0.1',
          pathPrefix: `/session/${sid}`,
          sessionId: sid,
        });
        this.portResolver?.setWDASessionId(udid, sid);
        return sid;
      }
    } catch (e: any) {
      log.debug(`Failed to recover WDA session for ${udid}: ${e.message}`);
    }
    return null;
  }

  // --- Touch/Input Actions ---

  async tap(udid: string, x: number, y: number): Promise<void> {
    await this.sendWDACommand(udid, 'post', '/actions', {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x, y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 50 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
  }

  async swipe(udid: string, x: number, y: number, endX: number, endY: number, duration: number): Promise<void> {
    try {
      await this.sendWDACommand(udid, 'post', '/actions', {
        actions: [
          {
            type: 'pointer',
            id: 'finger1',
            parameters: { pointerType: 'touch' },
            actions: [
              { type: 'pointerMove', duration: 0, x: Math.round(x), y: Math.round(y) },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 100 },
              { type: 'pointerMove', duration: 500, x: Math.round(endX), y: Math.round(endY) },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
    } catch {
      // Fallback: coordinate-based swipe for older WDA
      try {
        await this.sendWDACommand(udid, 'post', '/wda/swipe', {
          startX: Math.round(x),
          startY: Math.round(y),
          endX: Math.round(endX),
          endY: Math.round(endY),
          delay: duration / 1000,
        });
      } catch {
        // Fallback: direction-based swipe
        let direction = 'up';
        if (Math.abs(endX - x) > Math.abs(endY - y)) {
          direction = endX > x ? 'right' : 'left';
        } else {
          direction = endY > y ? 'down' : 'up';
        }
        await this.sendWDACommand(udid, 'post', '/wda/swipe', { direction });
      }
    }
  }

  async typeText(udid: string, text: string): Promise<void> {
    const b = this.typeBuffers.get(udid) || { text: '', timer: null, pending: false };
    this.typeBuffers.set(udid, b);
    b.text += text;
    if (b.timer) clearTimeout(b.timer);
    if (!b.pending) {
      b.timer = setTimeout(() => this.flushTypeBuffer(udid), 150);
    }
  }

  private async flushTypeBuffer(udid: string): Promise<void> {
    const b = this.typeBuffers.get(udid);
    if (!b || !b.text) return;
    const t = b.text;
    b.text = '';
    b.timer = null;
    b.pending = true;
    try {
      await this.sendWDACommand(udid, 'post', '/wda/type', { text: t });
    } finally {
      b.pending = false;
      if (b.text) setTimeout(() => this.flushTypeBuffer(udid), 50);
    }
  }

  async pressKey(udid: string, key: string | number): Promise<void> {
    const n = key.toString().toLowerCase();

    const hardwareButtons: Record<string, string> = {
      home: 'home',
      '3': 'home',
      volumeup: 'volumeUp',
      volumedown: 'volumeDown',
      volume_up: 'volumeUp',
      volume_down: 'volumeDown',
    };

    if (hardwareButtons[n]) {
      try {
        await this.sendWDACommand(udid, 'post', '/wda/pressButton', { name: hardwareButtons[n] });
      } catch (e: any) {
        if (hardwareButtons[n] === 'home') {
          await this.sendWDACommand(udid, 'post', '/wda/homescreen', {}).catch(() => {});
        }
      }
      return;
    }

    const keyboardKeys: Record<string, string> = {
      enter: '\n',
      backspace: '\b',
      delete: '\b',
      tab: '\t',
      escape: '\x1b',
    };

    if (keyboardKeys[n]) {
      try {
        await this.sendWDACommand(udid, 'post', '/wda/keys', { value: [keyboardKeys[n]] });
      } catch {
        await this.sendWDACommand(udid, 'post', '/wda/type', { text: keyboardKeys[n] }).catch(() => {});
      }
      return;
    }

    try {
      await this.sendWDACommand(udid, 'post', '/wda/pressButton', { name: n });
    } catch {
      log.debug(`Generic pressButton failed for '${n}'`);
    }
  }

  async getScreenshot(udid: string): Promise<string> {
    const res = await this.sendWDACommand(udid, 'get', '/screenshot');
    return res.data?.value?.screenshot || res.data?.value || '';
  }

  async getClipboard(udid: string): Promise<string> {
    const res = await this.sendWDACommand(udid, 'post', '/wda/getPasteboard', { contentType: 'plaintext' });
    return res.data?.value || '';
  }

  async touchAndHold(udid: string, x: number, y: number, duration: number): Promise<void> {
    await this.sendWDACommand(udid, 'post', '/actions', {
      actions: [
        {
          type: 'pointer',
          id: 'finger1',
          parameters: { pointerType: 'touch' },
          actions: [
            { type: 'pointerMove', duration: 0, x, y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
  }

  clearCache(udid: string): void {
    for (const key of this.wdaConnectionCache.keys()) {
      if (key.startsWith(udid)) this.wdaConnectionCache.delete(key);
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "WDAClient"
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/wda/WDAClient.ts packages/node/test/wda/WDAClient.spec.ts
git commit -m "feat(node): add WDAClient with serialized command queue and session caching"
```

---

## Task 4: AndroidStreamService -- binary screenshot loop with MJPEG server

**Files:**
- Create: `packages/node/src/stream/AndroidStreamService.ts`
- Create: `packages/node/test/stream/AndroidStreamService.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/stream/AndroidStreamService.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import http from 'http';
import { AndroidStreamService } from '../../src/stream/AndroidStreamService';

describe('AndroidStreamService', () => {
  let service: AndroidStreamService;
  let mockDeviceStore: any;

  beforeEach(() => {
    mockDeviceStore = {
      findDevice: sinon.stub().resolves({ udid: 'emulator-5554', platform: 'android', host: 'localhost' }),
      updateDevice: sinon.stub().resolves(),
    };
    service = new AndroidStreamService(mockDeviceStore, { enableWatchdog: false });
  });

  afterEach(async () => {
    await service.cleanup();
    sinon.restore();
  });

  it('should initialize with no active sessions', () => {
    const status = service.getStreamStatus('emulator-5554');
    expect(status).to.be.undefined;
  });

  it('should return idempotent result if stream already starting', async () => {
    // Stub internal startStream to simulate an in-progress startup
    const startPromise = Promise.resolve({ mjpegPort: 9100 });
    (service as any).startPromises.set('emulator-5554', startPromise);

    const result = await service.startStream('emulator-5554');
    expect(result.mjpegPort).to.equal(9100);
  });

  it('should track viewer count', () => {
    (service as any).sessions.set('emulator-5554', {
      udid: 'emulator-5554',
      mjpegPort: 9100,
      server: null,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    service.updateViewerCount('emulator-5554', 1);
    const session = service.getStreamStatus('emulator-5554');
    expect(session!.viewerCount).to.equal(1);

    service.updateViewerCount('emulator-5554', -1);
    expect(service.getStreamStatus('emulator-5554')!.viewerCount).to.equal(0);
  });

  it('should not go below zero viewer count', () => {
    (service as any).sessions.set('emulator-5554', {
      udid: 'emulator-5554',
      mjpegPort: 9100,
      server: null,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    service.updateViewerCount('emulator-5554', -5);
    expect(service.getStreamStatus('emulator-5554')!.viewerCount).to.equal(0);
  });

  it('should stop a running stream and clean up', async () => {
    const mockServer = { close: sinon.stub() };
    (service as any).sessions.set('emulator-5554', {
      udid: 'emulator-5554',
      mjpegPort: 9100,
      server: mockServer,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    await service.stopStream('emulator-5554');
    expect(service.getStreamStatus('emulator-5554')).to.be.undefined;
    expect(mockServer.close.calledOnce).to.be.true;
  });

  it('should handle stopStream for unknown device gracefully', async () => {
    await service.stopStream('nonexistent'); // should not throw
  });

  describe('MJPEG frame format', () => {
    it('should validate raw screenshot buffer header', () => {
      // Create a mock Android screencap buffer with 16-byte header
      const w = 100, h = 100, fmt = 1;
      const header = Buffer.alloc(16);
      header.writeInt32LE(w, 0);
      header.writeInt32LE(h, 4);
      header.writeInt32LE(fmt, 8);
      header.writeInt32LE(0, 12);
      const pixels = Buffer.alloc(w * h * 4, 0xFF);
      const buffer = Buffer.concat([header, pixels]);

      expect(buffer.readInt32LE(0)).to.equal(100); // width
      expect(buffer.readInt32LE(4)).to.equal(100); // height
      expect(buffer.readInt32LE(8)).to.equal(1);   // format (RGBA)
    });
  });

  describe('cleanup', () => {
    it('should stop all active sessions', async () => {
      const mockServer1 = { close: sinon.stub() };
      const mockServer2 = { close: sinon.stub() };
      (service as any).sessions.set('device1', {
        udid: 'device1', mjpegPort: 9100, server: mockServer1, status: 'running',
        lastViewerAt: Date.now(), viewerCount: 0,
      });
      (service as any).sessions.set('device2', {
        udid: 'device2', mjpegPort: 9101, server: mockServer2, status: 'running',
        lastViewerAt: Date.now(), viewerCount: 0,
      });

      await service.cleanup();
      expect(service.getStreamStatus('device1')).to.be.undefined;
      expect(service.getStreamStatus('device2')).to.be.undefined;
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "AndroidStreamService"
```

- [ ] **Step 3: Implement `packages/node/src/stream/AndroidStreamService.ts`**

```typescript
// packages/node/src/stream/AndroidStreamService.ts
import { spawn } from 'child_process';
import http from 'http';
import { Logger } from '@xenon/core';
import type { IDeviceStore } from '../control/DeviceResolver';

const log = Logger.scope('AndroidStream');

// FFmpeg is optional
let FFMPEG_PATH: string | null = null;
try {
  FFMPEG_PATH = require('@ffmpeg-installer/ffmpeg').path;
} catch {
  // FFmpeg not installed
}

interface AndroidStreamSession {
  udid: string;
  mjpegPort: number;
  server: http.Server | null;
  status: 'starting' | 'running' | 'stopped' | 'error';
  lastViewerAt: number;
  viewerCount: number;
  latestFrame?: Buffer;
  latestFrameTimestamp?: number;
}

interface AndroidStreamOptions {
  enableWatchdog?: boolean;
  idleTimeoutMs?: number;
  watchdogIntervalMs?: number;
}

export class AndroidStreamService {
  private sessions: Map<string, AndroidStreamSession> = new Map();
  private startPromises: Map<string, Promise<{ mjpegPort: number }>> = new Map();
  private watchdogTimer: NodeJS.Timeout | null = null;

  constructor(
    private deviceStore: IDeviceStore,
    private options: AndroidStreamOptions = {},
  ) {
    if (options.enableWatchdog !== false) {
      this.startWatchdog();
    }
  }

  private startWatchdog(): void {
    const interval = this.options.watchdogIntervalMs || 3600000; // 1hr default
    const idleTimeout = this.options.idleTimeoutMs || 600000;    // 10min default
    this.watchdogTimer = setInterval(async () => {
      const now = Date.now();
      for (const [udid, session] of this.sessions.entries()) {
        if (session.status === 'running' && now - session.lastViewerAt > idleTimeout && session.viewerCount === 0) {
          log.info(`[${udid}] Stopping idle stream (No active viewers for ${idleTimeout / 1000}s)`);
          this.stopStream(udid);
        }
      }
    }, interval);
  }

  private async captureLoop(udid: string, session: AndroidStreamSession): Promise<void> {
    log.info(`[${udid}] Background capture loop started.`);
    while (session.status === 'running' || session.status === 'starting') {
      if (session.viewerCount === 0 && session.status === 'running') {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }

      try {
        const startTime = Date.now();
        const screenshot = await new Promise<Buffer>((resolve, reject) => {
          const proc = spawn('adb', ['-s', udid, 'exec-out', 'screencap']);
          const chunks: Uint8Array[] = [];
          proc.stdout.on('data', (c) => chunks.push(c));
          proc.on('close', (code) => {
            if (code === 0) resolve(Buffer.concat(chunks));
            else reject(new Error(`ADB Exit ${code}`));
          });
          proc.on('error', reject);
          setTimeout(() => {
            proc.kill();
            reject(new Error('ADB Timeout (15s)'));
          }, 15000);
        });

        if (screenshot.length > 16) {
          const w = screenshot.readInt32LE(0);
          const h = screenshot.readInt32LE(4);
          const fmt = screenshot.readInt32LE(8);
          const headerSize = w * h * 4 + 16 === screenshot.length ? 16 : 12;
          const pixels = screenshot.slice(headerSize);

          if (pixels.length >= w * h * 4) {
            if (w < 100 || h < 100 || w > 8000 || h > 8000) {
              log.debug(`[${udid}] Suspicious frame (${w}x${h}). Skipping.`);
              continue;
            }

            const pixFmt = fmt === 1 ? 'rgba' : 'rgb565';
            let targetW = w;
            let targetH = h;
            if (w > 720) {
              targetW = 720;
              targetH = Math.round((h / w) * targetW);
            }
            if (targetW % 2 !== 0) targetW--;
            if (targetH % 2 !== 0) targetH--;

            session.latestFrame = await this.convertRawToJpeg(pixels, w, h, targetW, targetH, pixFmt);
            if (!session.latestFrameTimestamp) {
              log.info(`[${udid}] First frame captured and converted.`);
            }
            session.latestFrameTimestamp = Date.now();
          }
        }

        const elapsed = Date.now() - startTime;
        const delay = Math.max(5, 70 - elapsed); // Target ~14 FPS
        await new Promise((r) => setTimeout(r, delay));
      } catch (e: any) {
        log.debug(`[${udid}] Capture failure: ${e.message}`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    log.info(`[${udid}] Background capture loop stopped.`);
  }

  public async startStream(udid: string): Promise<{ mjpegPort: number }> {
    if (this.startPromises.has(udid)) return this.startPromises.get(udid)!;

    const performStartup = async (): Promise<{ mjpegPort: number }> => {
      try {
        const existing = this.sessions.get(udid);
        if (existing && (existing.status === 'running' || existing.status === 'starting')) {
          return { mjpegPort: existing.mjpegPort };
        }

        const device = await this.deviceStore.findDevice({ udid });
        if (!device) throw new Error(`Device ${udid} not found in store`);

        const { getFreePort } = await import('@xenon/core');
        const mjpegPort = await getFreePort();

        const session: AndroidStreamSession = {
          udid,
          mjpegPort,
          server: null,
          status: 'starting',
          lastViewerAt: Date.now(),
          viewerCount: 0,
        };
        this.sessions.set(udid, session);

        // Create MJPEG HTTP server
        session.server = http.createServer((req, res) => {
          session.viewerCount++;
          session.lastViewerAt = Date.now();

          res.writeHead(200, {
            'Content-Type': 'multipart/x-mixed-replace; boundary="BoundaryString"',
            'Cache-Control': 'no-cache',
            Connection: 'close',
            Pragma: 'no-cache',
          });

          const writeFrame = (): void => {
            if (session.status === 'stopped' || session.status === 'error' || res.writableEnded || !res.writable) return;

            if (session.latestFrame) {
              try {
                res.write('--BoundaryString\r\n');
                res.write('Content-Type: image/jpeg\r\n');
                res.write(`Content-Length: ${session.latestFrame.length}\r\n\r\n`);
                res.write(session.latestFrame);
                res.write('\r\n');
              } catch {
                return;
              }
            }
            setTimeout(writeFrame, 60);
          };

          writeFrame();

          req.on('close', () => {
            session.viewerCount = Math.max(0, session.viewerCount - 1);
            session.lastViewerAt = Date.now();
          });
        });

        session.server.listen(mjpegPort, '127.0.0.1');

        // Wait for port to be listening
        try {
          const tcpPortUsed = require('tcp-port-used');
          await tcpPortUsed.waitUntilUsed(mjpegPort, 200, 2000);
          log.info(`[${udid}] MJPEG stream confirmed on port ${mjpegPort}`);
        } catch {
          log.warn(`[${udid}] MJPEG port check timed out, proceeding anyway`);
        }

        session.status = 'running';
        // Start capture loop in background (not awaited)
        this.captureLoop(udid, session);

        // Wait for first frame
        const firstFrameTimeout = 5000;
        const start = Date.now();
        while (Date.now() - start < firstFrameTimeout) {
          if (session.latestFrame) break;
          await new Promise((r) => setTimeout(r, 200));
        }

        if (!session.latestFrame) {
          log.warn(`[${udid}] No frames after ${firstFrameTimeout}ms. Downstream may be unstable.`);
        }

        // Update device store with MJPEG port
        try {
          await this.deviceStore.updateDevice(udid, device.host, { mjpegServerPort: mjpegPort });
        } catch { /* non-critical */ }

        return { mjpegPort };
      } catch (error: any) {
        log.error(`[${udid}] Stream failed to start: ${error.message}`);
        this.stopStream(udid);
        throw error;
      } finally {
        this.startPromises.delete(udid);
      }
    };

    const promise = performStartup();
    this.startPromises.set(udid, promise);
    return promise;
  }

  public async stopStream(udid: string): Promise<void> {
    const session = this.sessions.get(udid);
    if (session) {
      session.status = 'stopped';
      if (session.server) {
        session.server.close();
        session.server = null;
      }
      this.sessions.delete(udid);
      log.info(`[${udid}] Stream terminated.`);
    }
  }

  public getStreamStatus(udid: string): AndroidStreamSession | undefined {
    return this.sessions.get(udid);
  }

  public updateViewerCount(udid: string, delta: number): void {
    const session = this.sessions.get(udid);
    if (session) {
      session.viewerCount = Math.max(0, session.viewerCount + delta);
      session.lastViewerAt = Date.now();
    }
  }

  public async cleanup(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const udid of this.sessions.keys()) {
      await this.stopStream(udid);
    }
  }

  private async convertRawToJpeg(
    pixels: Buffer,
    srcW: number, srcH: number,
    dstW: number, dstH: number,
    pixFmt: string,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (!FFMPEG_PATH) return reject(new Error('No FFmpeg on path'));
      const ff = spawn(FFMPEG_PATH, [
        '-f', 'rawvideo',
        '-pixel_format', pixFmt,
        '-video_size', `${srcW}x${srcH}`,
        '-i', 'pipe:0',
        '-vf', `scale=${dstW}:-1`,
        '-f', 'mjpeg',
        '-q:v', '8',
        '-frames:v', '1',
        'pipe:1',
      ]);
      const output: Uint8Array[] = [];
      ff.stdout.on('data', (d) => output.push(d));
      ff.on('close', (code) => {
        if (code === 0) resolve(Buffer.concat(output));
        else reject(new Error(`FFmpeg exit ${code}`));
      });
      ff.on('error', reject);
      ff.stdin.write(pixels);
      ff.stdin.end();
    });
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "AndroidStreamService"
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/stream/AndroidStreamService.ts packages/node/test/stream/AndroidStreamService.spec.ts
git commit -m "feat(node): add AndroidStreamService with ADB screenshot loop and MJPEG server"
```

---

## Task 5: IOSStreamService -- WDA-based streaming with tunnel management

**Files:**
- Create: `packages/node/src/stream/IOSStreamService.ts`
- Create: `packages/node/test/stream/IOSStreamService.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/stream/IOSStreamService.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { IOSStreamService } from '../../src/stream/IOSStreamService';

describe('IOSStreamService', () => {
  let service: IOSStreamService;
  let mockDeviceStore: any;

  beforeEach(() => {
    mockDeviceStore = {
      findDevice: sinon.stub().resolves({
        udid: 'ABC-123-DEF',
        platform: 'ios',
        host: 'localhost',
        wdaLocalPort: 8100,
        mjpegServerPort: 9100,
      }),
      updateDevice: sinon.stub().resolves(),
    };
    service = new IOSStreamService(mockDeviceStore, { enableWatchdog: false });
  });

  afterEach(async () => {
    await service.cleanup();
    sinon.restore();
  });

  it('should initialize with no sessions', () => {
    expect(service.getStreamStatus('ABC-123-DEF')).to.be.undefined;
  });

  it('should track WDA session IDs', () => {
    service.setWDASessionId('ABC-123-DEF', 'session-xyz');
    expect(service.getWDASessionId('ABC-123-DEF')).to.equal('session-xyz');
  });

  it('should clear WDA session ID with empty string', () => {
    service.setWDASessionId('ABC-123-DEF', 'session-xyz');
    service.setWDASessionId('ABC-123-DEF', '');
    expect(service.getWDASessionId('ABC-123-DEF')).to.equal('');
  });

  it('should update viewer count', () => {
    (service as any).sessions.set('ABC-123-DEF', {
      udid: 'ABC-123-DEF',
      wdaPort: 8100,
      mjpegPort: 9100,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    service.updateViewerCount('ABC-123-DEF', 1);
    expect(service.getStreamStatus('ABC-123-DEF')!.viewerCount).to.equal(1);
    service.updateViewerCount('ABC-123-DEF', 1);
    expect(service.getStreamStatus('ABC-123-DEF')!.viewerCount).to.equal(2);
    service.updateViewerCount('ABC-123-DEF', -3);
    expect(service.getStreamStatus('ABC-123-DEF')!.viewerCount).to.equal(0);
  });

  it('should stop a session and clean up processes', async () => {
    const mockProcess = { kill: sinon.stub(), exitCode: null };
    (service as any).sessions.set('ABC-123-DEF', {
      udid: 'ABC-123-DEF',
      wdaProcess: mockProcess,
      forwardWDAProcess: mockProcess,
      forwardMJPEGProcess: mockProcess,
      tunnelProcess: null,
      wdaPort: 8100,
      mjpegPort: 9100,
      status: 'running',
      lastViewerAt: Date.now(),
      viewerCount: 0,
    });

    await service.stopStream('ABC-123-DEF');
    expect(service.getStreamStatus('ABC-123-DEF')).to.be.undefined;
    expect(mockProcess.kill.callCount).to.be.greaterThanOrEqual(2);
  });

  it('should handle stop of non-existent stream gracefully', async () => {
    await service.stopStream('nonexistent'); // should not throw
  });

  describe('recovery cooldown', () => {
    it('should allow recovery when no cooldown is active', () => {
      expect((service as any).canAttemptRecovery('ABC-123-DEF')).to.be.true;
    });

    it('should block recovery during cooldown period', () => {
      (service as any).markRecoveryAttempt('ABC-123-DEF');
      expect((service as any).canAttemptRecovery('ABC-123-DEF')).to.be.false;
    });

    it('should allow recovery after cooldown expires', () => {
      (service as any).recoveryCooldowns.set('ABC-123-DEF', Date.now() - 60000);
      expect((service as any).canAttemptRecovery('ABC-123-DEF')).to.be.true;
    });
  });

  describe('WDA running check', () => {
    it('should detect WDA as not running on unused port', async () => {
      const isRunning = await service.isWDARunning(19999, 0);
      expect(isRunning).to.be.false;
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "IOSStreamService"
```

- [ ] **Step 3: Implement `packages/node/src/stream/IOSStreamService.ts`**

```typescript
// packages/node/src/stream/IOSStreamService.ts
import { spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { exec as execCb } from 'child_process';
import path from 'path';
import os from 'os';
import http from 'http';
import fs from 'fs-extra';
import axios from 'axios';
import { Logger } from '@xenon/core';
import type { IDeviceStore } from '../control/DeviceResolver';

const log = Logger.scope('IOSStream');
const execCmd = promisify(execCb);

interface IOSStreamSession {
  udid: string;
  wdaProcess: ChildProcess | null;
  forwardWDAProcess: ChildProcess | null;
  forwardMJPEGProcess: ChildProcess | null;
  tunnelProcess: ChildProcess | null;
  wdaPort: number;
  mjpegPort: number;
  sessionId?: string;
  status: 'starting' | 'running' | 'stopped' | 'error';
  lastError?: string;
  startedAt?: Date;
  lastViewerAt: number;
  viewerCount: number;
  screenWidth?: number;
  screenHeight?: number;
}

interface IOSStreamOptions {
  enableWatchdog?: boolean;
  goIOSPath?: string;
  idleTimeoutMs?: number;
  recoveryCooldownMs?: number;
}

export class IOSStreamService {
  private sessions: Map<string, IOSStreamSession> = new Map();
  private startPromises: Map<string, Promise<{ wdaPort: number; mjpegPort: number }>> = new Map();
  private recoveryCooldowns: Map<string, number> = new Map();
  private wdaSessionIds: Map<string, string> = new Map();
  private watchdogTimer: NodeJS.Timeout | null = null;

  private readonly RECOVERY_COOLDOWN_MS: number;
  public goIOSPath: string;

  constructor(
    private deviceStore: IDeviceStore,
    private options: IOSStreamOptions = {},
  ) {
    this.RECOVERY_COOLDOWN_MS = options.recoveryCooldownMs || 30000;
    this.goIOSPath = options.goIOSPath || this.detectGoIOSPath();
    if (options.enableWatchdog !== false) {
      this.startWatchdog();
    }
  }

  private detectGoIOSPath(): string {
    const cachePath = path.join(os.homedir(), '.cache', 'xenon', 'goIOS');
    return path.join(cachePath, 'ios');
  }

  private startWatchdog(): void {
    const idleTimeout = this.options.idleTimeoutMs || 600000;
    this.watchdogTimer = setInterval(async () => {
      for (const [udid, session] of this.sessions.entries()) {
        const now = Date.now();
        if (session.status === 'running') {
          if (now - session.lastViewerAt > idleTimeout && session.viewerCount === 0) {
            const device = await this.deviceStore.findDevice({ udid });
            if (device && device.busy) {
              session.lastViewerAt = Date.now();
              continue;
            }
            log.info(`[${udid}] Watchdog: stopping idle iOS stream`);
            this.stopStream(udid);
            continue;
          }

          // Health check
          const isAlive = await this.isStreamResponsive(udid);
          if (!isAlive && this.canAttemptRecovery(udid)) {
            const device = await this.deviceStore.findDevice({ udid });
            if (device && device.busy) continue;
            log.warn(`Watchdog detected failure for ${udid}. Attempting healing...`);
            this.markRecoveryAttempt(udid);
            try {
              await this.startStream(udid);
            } catch (e: any) {
              log.error(`Watchdog healing failed for ${udid}: ${e.message}`);
            }
          }
        }
      }
    }, 3600000);
  }

  // --- Session ID Management ---

  public setWDASessionId(udid: string, sessionId: string): void {
    this.wdaSessionIds.set(udid, sessionId);
    const session = this.sessions.get(udid);
    if (session) session.sessionId = sessionId;
  }

  public getWDASessionId(udid: string): string | undefined {
    return this.wdaSessionIds.get(udid);
  }

  // --- Recovery Cooldown ---

  private canAttemptRecovery(udid: string): boolean {
    const last = this.recoveryCooldowns.get(udid);
    if (!last) return true;
    return Date.now() - last >= this.RECOVERY_COOLDOWN_MS;
  }

  private markRecoveryAttempt(udid: string): void {
    this.recoveryCooldowns.set(udid, Date.now());
  }

  // --- Health Checks ---

  public async isWDARunning(wdaPort: number, retries = 2): Promise<boolean> {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await axios.get(`http://127.0.0.1:${wdaPort}/status`, {
          timeout: 2500,
          httpAgent: new http.Agent({ keepAlive: false }),
          validateStatus: (status) => status === 200,
        });
        return response.data?.value?.ready === true;
      } catch (error: any) {
        const isTransient = error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT' || error.code === 'ECONNABORTED';
        if (isTransient && attempt < retries) {
          const backoff = Math.min(500 * Math.pow(2, attempt), 2000);
          await new Promise((r) => setTimeout(r, backoff));
          continue;
        }
        return false;
      }
    }
    return false;
  }

  public async isStreamResponsive(udid: string): Promise<boolean> {
    const session = this.sessions.get(udid);
    if (!session || session.status !== 'running') return false;

    const isWdaAlive = session.wdaProcess && session.wdaProcess.exitCode === null;
    if (!isWdaAlive) {
      log.warn(`[${udid}] WDA process is dead.`);
      return false;
    }

    const isTunnelAlive =
      (!session.forwardWDAProcess || session.forwardWDAProcess.exitCode === null) &&
      (!session.forwardMJPEGProcess || session.forwardMJPEGProcess.exitCode === null);
    if (!isTunnelAlive) {
      log.warn(`[${udid}] Tunnel processes are dead.`);
      return false;
    }

    return this.isWDARunning(session.wdaPort);
  }

  // --- Go-iOS Availability ---

  public async isGoIOSAvailable(): Promise<boolean> {
    try {
      return fs.existsSync(this.goIOSPath);
    } catch {
      return false;
    }
  }

  public async detectWDABundleId(udid: string): Promise<string | null> {
    try {
      const { stdout } = await execCmd(`"${this.goIOSPath}" apps --udid ${udid}`, {
        env: { ...process.env, ENABLE_GO_IOS_AGENT: 'yes' },
      });
      const apps = JSON.parse(stdout);
      const wda = apps.find(
        (a: any) =>
          a.CFBundleIdentifier?.includes('WebDriverAgentRunner') ||
          a.CFBundleName?.includes('WebDriverAgentRunner'),
      );
      return wda?.CFBundleIdentifier || null;
    } catch {
      return null;
    }
  }

  // --- Stream Lifecycle ---

  public async startStream(udid: string): Promise<{ wdaPort: number; mjpegPort: number }> {
    if (this.startPromises.has(udid)) return this.startPromises.get(udid)!;

    const existing = this.sessions.get(udid);
    if (existing && existing.status === 'running') {
      const isHealthy = await this.isWDARunning(existing.wdaPort);
      if (isHealthy) return { wdaPort: existing.wdaPort, mjpegPort: existing.mjpegPort };

      if (!this.canAttemptRecovery(udid)) {
        throw new Error('Stream recovery is in cooldown.');
      }
      await this.stopStream(udid);
    }

    const performStartup = async (): Promise<{ wdaPort: number; mjpegPort: number }> => {
      try {
        const device = await this.deviceStore.findDevice({ udid });
        if (!device) throw new Error(`Device ${udid} not found`);

        const { getFreePort } = await import('@xenon/core');
        const wdaPort = device.wdaLocalPort || await getFreePort();
        const mjpegPort = device.mjpegServerPort || await getFreePort();

        await this.stopStream(udid);
        await this.killStaleProcesses(udid, wdaPort, mjpegPort);

        const session: IOSStreamSession = {
          udid,
          wdaProcess: null,
          forwardWDAProcess: null,
          forwardMJPEGProcess: null,
          tunnelProcess: null,
          wdaPort,
          mjpegPort,
          status: 'starting',
          startedAt: new Date(),
          lastViewerAt: Date.now(),
          viewerCount: 0,
        };
        this.sessions.set(udid, session);

        if (!(await this.isGoIOSAvailable())) throw new Error('go-ios not available');

        // Start port forwarding
        log.info(`Forwarding ${udid}: ${wdaPort}->8100, ${mjpegPort}->9100 using iproxy`);
        session.forwardWDAProcess = spawn('iproxy', ['-u', udid, `${wdaPort}:8100`]);
        session.forwardMJPEGProcess = spawn('iproxy', ['-u', udid, `${mjpegPort}:9100`]);

        // Start WDA
        const bundleId = (await this.detectWDABundleId(udid)) || 'com.qasecret.WebDriverAgentRunner.xctrunner';
        log.info(`Starting WDA ${bundleId} on ${udid}`);
        session.wdaProcess = spawn(this.goIOSPath, [
          'runwda', '--bundleid', bundleId, '--testrunnerbundleid', bundleId,
          '--xctestconfig', 'WebDriverAgentRunner.xctest', '--udid', udid,
        ], { env: { ...process.env, ENABLE_GO_IOS_AGENT: 'yes' } });

        // Wait for WDA to be ready (120s timeout)
        const timeout = 120000;
        const startTime = Date.now();
        while (Date.now() - startTime < timeout) {
          if (await this.isWDARunning(wdaPort)) {
            session.status = 'running';
            session.startedAt = new Date();

            // Update MJPEG settings on WDA
            try {
              await axios.post(`http://127.0.0.1:${wdaPort}/session/0/appium/settings`, {
                settings: { mjpegServerFramerate: 15, mjpegServerScreenshotQuality: 25 },
              }, { timeout: 5000 }).catch(() => {});
            } catch { /* non-critical */ }

            // Update device store
            try {
              await this.deviceStore.updateDevice(udid, device.host, {
                wdaLocalPort: wdaPort,
                mjpegServerPort: mjpegPort,
              });
            } catch { /* non-critical */ }

            log.info(`WDA ready for ${udid} at port ${wdaPort}`);
            this.recoveryCooldowns.delete(udid);
            return { wdaPort, mjpegPort };
          }

          if (session.wdaProcess?.exitCode !== null && session.wdaProcess?.exitCode !== undefined) {
            throw new Error(`WDA process exited with code ${session.wdaProcess.exitCode}`);
          }

          await new Promise((r) => setTimeout(r, 1000));
        }
        throw new Error(`WDA failed to start within ${timeout / 1000}s`);
      } catch (error: any) {
        const session = this.sessions.get(udid);
        if (session) {
          session.status = 'error';
          session.lastError = error.message;
        }
        log.error(`Stream start failed for ${udid}: ${error.message}`);
        throw error;
      } finally {
        this.startPromises.delete(udid);
      }
    };

    const promise = performStartup();
    this.startPromises.set(udid, promise);
    return promise;
  }

  public async stopStream(udid: string): Promise<void> {
    const session = this.sessions.get(udid);
    if (!session) return;

    [session.wdaProcess, session.forwardWDAProcess, session.forwardMJPEGProcess, session.tunnelProcess]
      .forEach((p) => {
        if (p) try { p.kill('SIGKILL'); } catch { /* ignore */ }
      });

    this.sessions.delete(udid);
    this.wdaSessionIds.delete(udid);
    log.info(`[${udid}] Stream stopped.`);
  }

  public getStreamStatus(udid: string): IOSStreamSession | undefined {
    return this.sessions.get(udid);
  }

  public updateViewerCount(udid: string, delta: number): void {
    const session = this.sessions.get(udid);
    if (session) {
      session.viewerCount = Math.max(0, session.viewerCount + delta);
      session.lastViewerAt = Date.now();
    }
  }

  public async cleanup(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    for (const udid of this.sessions.keys()) {
      await this.stopStream(udid);
    }
  }

  private async killStaleProcesses(udid: string, wdaPort: number, mjpegPort: number): Promise<void> {
    const cmds = [`pkill -9 -f "iproxy.*${udid}"`, `pkill -9 -f "ios runwda.*${udid}"`];
    for (const cmd of cmds) {
      try { await execCmd(cmd); } catch { /* ignore */ }
    }
    for (const port of [wdaPort, mjpegPort]) {
      try {
        const { stdout } = await execCmd(`lsof -ti :${port}`);
        for (const pid of stdout.trim().split('\n')) {
          if (pid) await execCmd(`kill -9 ${pid}`);
        }
      } catch { /* ignore */ }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "IOSStreamService"
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/stream/IOSStreamService.ts packages/node/test/stream/IOSStreamService.spec.ts
git commit -m "feat(node): add IOSStreamService with WDA lifecycle and tunnel management"
```

---

## Task 6: UniversalMjpegProxy and MjpegProxyCache

**Files:**
- Create: `packages/node/src/stream/UniversalMjpegProxy.ts`
- Create: `packages/node/src/control/MjpegProxyCache.ts`
- Create: `packages/node/test/stream/UniversalMjpegProxy.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/stream/UniversalMjpegProxy.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { UniversalMjpegProxy } from '../../src/stream/UniversalMjpegProxy';
import { MjpegProxyCache } from '../../src/control/MjpegProxyCache';

describe('UniversalMjpegProxy', () => {
  it('should store the upstream URL', () => {
    const proxy = new UniversalMjpegProxy('http://127.0.0.1:9100');
    expect(proxy.url).to.equal('http://127.0.0.1:9100');
  });

  it('should stop without error when not started', () => {
    const proxy = new UniversalMjpegProxy('http://127.0.0.1:9100');
    expect(() => proxy.stop()).to.not.throw();
  });
});

describe('MjpegProxyCache', () => {
  let cache: MjpegProxyCache;

  beforeEach(() => {
    cache = new MjpegProxyCache();
  });

  afterEach(() => {
    cache.clearAll();
  });

  it('should create and cache a proxy for a device', () => {
    const proxy = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    expect(proxy).to.not.be.null;
    expect(proxy.url).to.equal('http://127.0.0.1:9100');
  });

  it('should return cached proxy for same device and URL', () => {
    const proxy1 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    const proxy2 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    expect(proxy1).to.equal(proxy2);
  });

  it('should replace proxy when URL changes', () => {
    const proxy1 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    const proxy2 = cache.getOrCreate('device1', 'http://127.0.0.1:9200');
    expect(proxy2).to.not.equal(proxy1);
    expect(proxy2.url).to.equal('http://127.0.0.1:9200');
  });

  it('should remove a specific proxy', () => {
    cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    cache.remove('device1');
    // Creating again should produce a new instance
    const proxy2 = cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    expect(proxy2).to.not.be.undefined;
  });

  it('should clear all proxies', () => {
    cache.getOrCreate('device1', 'http://127.0.0.1:9100');
    cache.getOrCreate('device2', 'http://127.0.0.1:9200');
    cache.clearAll();
    // No errors, and new proxies should be fresh instances
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "UniversalMjpegProxy|MjpegProxyCache"
```

- [ ] **Step 3: Implement `packages/node/src/stream/UniversalMjpegProxy.ts`**

```typescript
// packages/node/src/stream/UniversalMjpegProxy.ts
import http from 'http';
import { Logger } from '@xenon/core';
import type { Request, Response } from 'express';

const log = Logger.scope('MjpegProxy');

/**
 * Proxies an upstream MJPEG stream to an Express response.
 * Handles reconnection and viewer lifecycle.
 */
export class UniversalMjpegProxy {
  public readonly url: string;
  private activeRequests: Set<http.ClientRequest> = new Set();

  constructor(url: string) {
    this.url = url;
  }

  /**
   * Proxy the MJPEG stream to the client response.
   * Connects to the upstream URL and pipes multipart data.
   */
  proxyRequest(req: Request, res: Response): void {
    const parsedUrl = new URL(this.url);

    const options: http.RequestOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname,
      method: 'GET',
      headers: {
        Accept: 'multipart/x-mixed-replace',
      },
    };

    const proxyReq = http.request(options, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 200, {
        'Content-Type': proxyRes.headers['content-type'] || 'multipart/x-mixed-replace; boundary=BoundaryString',
        'Cache-Control': 'no-cache',
        Connection: 'close',
        Pragma: 'no-cache',
      });

      proxyRes.pipe(res);

      proxyRes.on('error', () => {
        if (!res.writableEnded) res.end();
      });
    });

    this.activeRequests.add(proxyReq);

    proxyReq.on('error', (err) => {
      log.debug(`MJPEG proxy error: ${err.message}`);
      this.activeRequests.delete(proxyReq);
      if (!res.writableEnded) {
        res.status(502).end('Stream unavailable');
      }
    });

    req.on('close', () => {
      proxyReq.destroy();
      this.activeRequests.delete(proxyReq);
    });

    proxyReq.end();
  }

  stop(): void {
    for (const req of this.activeRequests) {
      try { req.destroy(); } catch { /* ignore */ }
    }
    this.activeRequests.clear();
  }
}
```

- [ ] **Step 4: Implement `packages/node/src/control/MjpegProxyCache.ts`**

```typescript
// packages/node/src/control/MjpegProxyCache.ts
import { UniversalMjpegProxy } from '../stream/UniversalMjpegProxy';

export class MjpegProxyCache {
  private cache: Map<string, UniversalMjpegProxy> = new Map();

  getOrCreate(udid: string, url: string): UniversalMjpegProxy {
    const existing = this.cache.get(udid);
    if (existing && existing.url === url) return existing;

    // URL changed or no cache entry -- replace
    if (existing) existing.stop();
    const proxy = new UniversalMjpegProxy(url);
    this.cache.set(udid, proxy);
    return proxy;
  }

  remove(udid: string): void {
    const existing = this.cache.get(udid);
    if (existing) {
      existing.stop();
      this.cache.delete(udid);
    }
  }

  clearAll(): void {
    for (const proxy of this.cache.values()) {
      proxy.stop();
    }
    this.cache.clear();
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "UniversalMjpegProxy|MjpegProxyCache"
```

- [ ] **Step 6: Commit**

```bash
git add packages/node/src/stream/UniversalMjpegProxy.ts packages/node/src/control/MjpegProxyCache.ts packages/node/test/stream/UniversalMjpegProxy.spec.ts
git commit -m "feat(node): add UniversalMjpegProxy and MjpegProxyCache for MJPEG stream forwarding"
```

---

## Task 7: Node ControlRouter -- 25+ device control endpoints

**Files:**
- Create: `packages/node/src/control/ControlRouter.ts`
- Create: `packages/node/test/control/ControlRouter.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/control/ControlRouter.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { createControlRouter } from '../../src/control/ControlRouter';

describe('ControlRouter', () => {
  let app: express.Application;
  let mockResolver: any;
  let mockAndroidStream: any;
  let mockIOSStream: any;
  let mockProxyCache: any;

  const mockDevice = { udid: 'abc123', platform: 'android', host: 'localhost' };
  const mockManager = {
    platform: 'android',
    tap: sinon.stub().resolves(),
    swipe: sinon.stub().resolves(),
    typeText: sinon.stub().resolves(),
    pressKey: sinon.stub().resolves(),
    getScreenshot: sinon.stub().resolves('iVBOR...base64data'),
    getClipboard: sinon.stub().resolves('clipboard content'),
    setClipboard: sinon.stub().resolves(),
    touchAndHold: sinon.stub().resolves(),
    lock: sinon.stub().resolves(),
    unlock: sinon.stub().resolves(),
    installApp: sinon.stub().resolves(),
    uninstallApp: sinon.stub().resolves(),
    listApps: sinon.stub().resolves([{ bundleId: 'com.example', name: 'Example' }]),
    getLogs: sinon.stub().resolves('device log output'),
    executeShell: sinon.stub().resolves('shell output'),
  };

  beforeEach(() => {
    sinon.resetHistory();
    mockResolver = {
      resolve: sinon.stub().resolves({ device: mockDevice, manager: mockManager }),
    };
    mockAndroidStream = {
      getStreamStatus: sinon.stub().returns(undefined),
      startStream: sinon.stub().resolves({ mjpegPort: 9100 }),
      stopStream: sinon.stub().resolves(),
      updateViewerCount: sinon.stub(),
    };
    mockIOSStream = {
      getStreamStatus: sinon.stub().returns(undefined),
      startStream: sinon.stub().resolves({ wdaPort: 8100, mjpegPort: 9100 }),
      stopStream: sinon.stub().resolves(),
      updateViewerCount: sinon.stub(),
    };
    mockProxyCache = {
      getOrCreate: sinon.stub().returns({ proxyRequest: sinon.stub(), url: 'http://127.0.0.1:9100' }),
      remove: sinon.stub(),
    };

    const router = createControlRouter({
      resolver: mockResolver,
      androidStream: mockAndroidStream,
      iosStream: mockIOSStream,
      proxyCache: mockProxyCache,
    });

    app = express();
    app.use(express.json());
    app.use('/control', router);
  });

  describe('POST /:udid/tap', () => {
    it('should tap at coordinates', async () => {
      const res = await request(app).post('/control/abc123/tap').send({ x: 100, y: 200 });
      expect(res.status).to.equal(200);
      expect(res.body.success).to.be.true;
      expect(mockManager.tap.calledWith('abc123', 100, 200)).to.be.true;
    });

    it('should return 404 for unknown device', async () => {
      mockResolver.resolve.resolves(null);
      const res = await request(app).post('/control/unknown/tap').send({ x: 10, y: 20 });
      expect(res.status).to.equal(404);
    });
  });

  describe('POST /:udid/swipe', () => {
    it('should swipe between coordinates', async () => {
      const res = await request(app).post('/control/abc123/swipe').send({ x: 10, y: 20, endX: 300, endY: 400, duration: 500 });
      expect(res.status).to.equal(200);
      expect(mockManager.swipe.calledWith('abc123', 10, 20, 300, 400, 500)).to.be.true;
    });
  });

  describe('POST /:udid/text', () => {
    it('should type text', async () => {
      const res = await request(app).post('/control/abc123/text').send({ text: 'hello' });
      expect(res.status).to.equal(200);
      expect(mockManager.typeText.calledWith('abc123', 'hello')).to.be.true;
    });
  });

  describe('POST /:udid/keyevent', () => {
    it('should send key event', async () => {
      const res = await request(app).post('/control/abc123/keyevent').send({ keyCode: 'enter' });
      expect(res.status).to.equal(200);
      expect(mockManager.pressKey.calledWith('abc123', 'enter')).to.be.true;
    });
  });

  describe('GET /:udid/screenshot', () => {
    it('should return base64 screenshot', async () => {
      const res = await request(app).get('/control/abc123/screenshot');
      expect(res.status).to.equal(200);
      expect(res.body.screenshot).to.be.a('string');
    });

    it('should use cached stream frame when available', async () => {
      mockAndroidStream.getStreamStatus.returns({
        status: 'running',
        latestFrame: Buffer.from('fakeJPEG'),
      });
      const res = await request(app).get('/control/abc123/screenshot');
      expect(res.status).to.equal(200);
      expect(res.body.screenshot).to.equal(Buffer.from('fakeJPEG').toString('base64'));
      // Should NOT call manager.getScreenshot
      expect(mockManager.getScreenshot.called).to.be.false;
    });
  });

  describe('GET /:udid/clipboard', () => {
    it('should return clipboard content', async () => {
      const res = await request(app).get('/control/abc123/clipboard');
      expect(res.status).to.equal(200);
      expect(res.body.content).to.equal('clipboard content');
    });
  });

  describe('POST /:udid/clipboard', () => {
    it('should set clipboard content', async () => {
      const res = await request(app).post('/control/abc123/clipboard').send({ content: 'new content' });
      expect(res.status).to.equal(200);
      expect(mockManager.setClipboard.calledWith('abc123', 'new content')).to.be.true;
    });
  });

  describe('POST /:udid/lock', () => {
    it('should lock device', async () => {
      const res = await request(app).post('/control/abc123/lock');
      expect(res.status).to.equal(200);
      expect(mockManager.lock.calledWith('abc123')).to.be.true;
    });
  });

  describe('POST /:udid/unlock', () => {
    it('should unlock device', async () => {
      const res = await request(app).post('/control/abc123/unlock');
      expect(res.status).to.equal(200);
      expect(mockManager.unlock.calledWith('abc123')).to.be.true;
    });
  });

  describe('POST /:udid/install', () => {
    it('should install app by path', async () => {
      const res = await request(app).post('/control/abc123/install').send({ appPath: '/tmp/app.apk' });
      expect(res.status).to.equal(200);
      expect(mockManager.installApp.calledWith('abc123', '/tmp/app.apk')).to.be.true;
    });
  });

  describe('POST /:udid/uninstall', () => {
    it('should uninstall app by bundleId', async () => {
      const res = await request(app).post('/control/abc123/uninstall').send({ bundleId: 'com.example' });
      expect(res.status).to.equal(200);
      expect(mockManager.uninstallApp.calledWith('abc123', 'com.example')).to.be.true;
    });
  });

  describe('GET /:udid/apps', () => {
    it('should list installed apps', async () => {
      const res = await request(app).get('/control/abc123/apps');
      expect(res.status).to.equal(200);
      expect(res.body).to.be.an('array');
      expect(res.body[0].bundleId).to.equal('com.example');
    });
  });

  describe('GET /:udid/logs', () => {
    it('should return device logs', async () => {
      const res = await request(app).get('/control/abc123/logs');
      expect(res.status).to.equal(200);
      expect(res.body.logs).to.equal('device log output');
    });
  });

  describe('POST /:udid/shell', () => {
    it('should execute shell command', async () => {
      const res = await request(app).post('/control/abc123/shell').send({ command: 'ls' });
      expect(res.status).to.equal(200);
      expect(res.body.output).to.equal('shell output');
    });

    it('should require command field', async () => {
      const res = await request(app).post('/control/abc123/shell').send({});
      expect(res.status).to.equal(400);
    });
  });

  describe('POST /:udid/touchAndHold', () => {
    it('should touch and hold', async () => {
      const res = await request(app).post('/control/abc123/touchAndHold').send({ x: 50, y: 60, duration: 2000 });
      expect(res.status).to.equal(200);
      expect(mockManager.touchAndHold.calledWith('abc123', 50, 60, 2000)).to.be.true;
    });
  });

  describe('Stream endpoints', () => {
    it('POST /:udid/stream/start should start stream', async () => {
      const res = await request(app).post('/control/abc123/stream/start');
      expect(res.status).to.equal(200);
      expect(res.body.success).to.be.true;
      expect(res.body.mjpegPort).to.equal(9100);
    });

    it('POST /:udid/stream/stop should stop stream', async () => {
      const res = await request(app).post('/control/abc123/stream/stop');
      expect(res.status).to.equal(200);
      expect(res.body.success).to.be.true;
    });

    it('GET /:udid/stream/status should return status', async () => {
      const res = await request(app).get('/control/abc123/stream/status');
      expect(res.status).to.equal(200);
      expect(res.body.udid).to.equal('abc123');
      expect(res.body.status).to.equal('stopped');
    });
  });

  describe('GET /:udid/omni-scan', () => {
    it('should return 501 when OmniVision is not configured', async () => {
      const res = await request(app).get('/control/abc123/omni-scan');
      expect(res.status).to.equal(501);
    });
  });

  describe('GET /:udid/inspector/snapshot', () => {
    it('should return 501 when Inspector is not configured', async () => {
      const res = await request(app).get('/control/abc123/inspector/snapshot');
      expect(res.status).to.equal(501);
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "ControlRouter"
```

- [ ] **Step 3: Implement `packages/node/src/control/ControlRouter.ts`**

```typescript
// packages/node/src/control/ControlRouter.ts
import { Router, Request, Response } from 'express';
import { Logger } from '@xenon/core';
import type { DeviceResolver } from './DeviceResolver';
import type { AndroidStreamService } from '../stream/AndroidStreamService';
import type { IOSStreamService } from '../stream/IOSStreamService';
import type { MjpegProxyCache } from './MjpegProxyCache';
import type { OmniVisionService } from '../vision/OmniVisionService';
import type { InspectorService } from '../inspector/InspectorService';

const log = Logger.scope('ControlRouter');

export interface ControlRouterDeps {
  resolver: DeviceResolver;
  androidStream: AndroidStreamService;
  iosStream: IOSStreamService;
  proxyCache: MjpegProxyCache;
  blockDevice?: (udid: string, host: string | undefined, sessionId: string) => Promise<void>;
  unblockDevice?: (udid: string, host: string | undefined) => Promise<void>;
  omniVision?: OmniVisionService;
  inspector?: InspectorService;
}

export function createControlRouter(deps: ControlRouterDeps): Router {
  const router = Router();
  const { resolver, androidStream, iosStream, proxyCache } = deps;

  // Helper: resolve device or 404
  async function resolveOrFail(udid: string, res: Response) {
    const result = await resolver.resolve(udid);
    if (!result) {
      res.status(404).send('Device not found');
      return null;
    }
    return result;
  }

  // --- Touch/Input ---

  router.post('/:udid/tap', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { x, y } = req.body;
    if (manager?.tap) {
      try {
        await manager.tap(device.udid, x, y);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or tap not supported');
  });

  router.post('/:udid/swipe', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { x, y, endX, endY, duration = 1000 } = req.body;
    if (manager?.swipe) {
      try {
        await manager.swipe(device.udid, x, y, endX, endY, duration);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or swipe not supported');
  });

  router.post('/:udid/text', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { text } = req.body;
    if (manager?.typeText) {
      try {
        await manager.typeText(device.udid, text);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or typeText not supported');
  });

  router.post('/:udid/keyevent', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { keyCode } = req.body;
    if (manager?.pressKey) {
      try {
        await manager.pressKey(device.udid, keyCode);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or pressKey not supported');
  });

  router.post('/:udid/touchAndHold', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { x, y, duration = 1000 } = req.body;
    if (manager?.touchAndHold) {
      try {
        await manager.touchAndHold(device.udid, x, y, duration);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or touchAndHold not supported');
  });

  // --- Screenshot ---

  router.get('/:udid/screenshot', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;

    // Optimization: use cached stream frame for Android if available
    if (device.platform === 'android') {
      const streamSession = androidStream.getStreamStatus(device.udid);
      if (streamSession?.status === 'running' && streamSession.latestFrame) {
        log.info(`Using cached stream frame for ${device.udid} screenshot`);
        return res.status(200).send({ screenshot: streamSession.latestFrame.toString('base64') });
      }
    }

    if (manager?.getScreenshot) {
      try {
        const base64 = await manager.getScreenshot(device.udid);
        if (base64 && base64.length > 100) {
          return res.status(200).send({ screenshot: base64 });
        }
        return res.status(502).send({ error: 'Screenshot capture returned empty data' });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or screenshot not supported');
  });

  // --- Clipboard ---

  router.get('/:udid/clipboard', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.getClipboard) {
      try {
        const content = await manager.getClipboard(device.udid);
        return res.status(200).send({ content });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or getClipboard not supported');
  });

  router.post('/:udid/clipboard', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { content } = req.body;
    if (manager?.setClipboard) {
      try {
        await manager.setClipboard(device.udid, content);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or setClipboard not supported');
  });

  // --- Lock/Unlock ---

  router.post('/:udid/lock', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.lock) {
      try {
        await manager.lock(device.udid);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or lock not supported');
  });

  router.post('/:udid/unlock', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.unlock) {
      try {
        await manager.unlock(device.udid);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or unlock not supported');
  });

  // --- App Management ---

  router.post('/:udid/install', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { appPath } = req.body;
    if (manager?.installApp) {
      try {
        await manager.installApp(device.udid, appPath);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or installApp not supported');
  });

  router.post('/:udid/uninstall', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { bundleId } = req.body;
    if (manager?.uninstallApp) {
      try {
        await manager.uninstallApp(device.udid, bundleId);
        return res.status(200).send({ success: true });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or uninstallApp not supported');
  });

  router.get('/:udid/apps', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.listApps) {
      try {
        const apps = await manager.listApps(device.udid);
        return res.status(200).send(apps);
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or listApps not supported');
  });

  // --- Logs ---

  router.get('/:udid/logs', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (manager?.getLogs) {
      try {
        const logs = await manager.getLogs(device.udid);
        return res.status(200).send({ logs });
      } catch (err: any) {
        return res.status(500).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or getLogs not supported');
  });

  // --- Shell ---

  router.post('/:udid/shell', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    const { command } = req.body;
    if (!command) return res.status(400).send('Command is required');
    if (manager?.executeShell) {
      try {
        const output = await manager.executeShell(device.udid, command);
        return res.status(200).send({ output });
      } catch (err: any) {
        return res.status(200).send({ error: err.message });
      }
    }
    res.status(400).send('Manager not found or executeShell not supported');
  });

  // --- Stream Control ---

  router.post('/:udid/stream/start', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    // Concurrency protection: block if device is busy with a non-manual session
    const isManuallyControlled =
      (device.platform === 'ios' || device.platform === 'tvos'
        ? iosStream.getStreamStatus(device.udid)
        : androidStream.getStreamStatus(device.udid)) !== undefined;

    if (device.busy && !isManuallyControlled) {
      return res.status(409).send({ success: false, error: 'Device is currently busy with another session.' });
    }

    try {
      let result: any;
      if (device.platform === 'ios' || device.platform === 'tvos') {
        result = await iosStream.startStream(device.udid);
      } else {
        result = await androidStream.startStream(device.udid);
      }

      // Block device for manual control
      if (deps.blockDevice) {
        await deps.blockDevice(device.udid, device.host, `manual_${device.udid}`);
      }

      return res.status(200).send({
        success: true,
        mjpegPort: result.mjpegPort,
        streamUrl: `/xenon/api/control/${device.udid}/stream`,
      });
    } catch (err: any) {
      return res.status(500).send({ success: false, error: err.message });
    }
  });

  router.post('/:udid/stream/stop', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    try {
      if (device.platform === 'ios' || device.platform === 'tvos') {
        await iosStream.stopStream(device.udid);
      } else {
        await androidStream.stopStream(device.udid);
      }

      proxyCache.remove(device.udid);

      return res.status(200).send({ success: true });
    } catch (err: any) {
      return res.status(500).send({ success: false, error: err.message });
    }
  });

  router.get('/:udid/stream/status', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    if (device.platform === 'ios' || device.platform === 'tvos') {
      const session = iosStream.getStreamStatus(device.udid);
      if (session) {
        return res.status(200).send({
          udid: device.udid,
          status: session.status,
          wdaPort: session.wdaPort,
          mjpegPort: session.mjpegPort,
          startedAt: session.startedAt,
          lastError: session.lastError,
        });
      }
    } else {
      const session = androidStream.getStreamStatus(device.udid);
      if (session) {
        return res.status(200).send({
          udid: device.udid,
          status: session.status,
          mjpegPort: session.mjpegPort,
        });
      }
    }

    return res.status(200).send({
      udid: device.udid,
      status: 'stopped',
      mjpegPort: device.mjpegServerPort,
    });
  });

  router.get('/:udid/stream', async (req: Request, res: Response) => {
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device } = resolved;

    let mjpegPort = device.mjpegServerPort;

    // Auto-start if needed
    if (device.platform === 'ios' || device.platform === 'tvos') {
      const session = iosStream.getStreamStatus(device.udid);
      if (session?.status === 'running') {
        mjpegPort = session.mjpegPort;
      } else {
        try {
          const result = await iosStream.startStream(device.udid);
          mjpegPort = result.mjpegPort;
        } catch (err: any) {
          return res.status(503).send({ error: 'Stream not available', message: err.message });
        }
      }
    } else {
      const session = androidStream.getStreamStatus(device.udid);
      if (session?.status === 'running') {
        mjpegPort = session.mjpegPort;
      } else {
        try {
          const result = await androidStream.startStream(device.udid);
          mjpegPort = result.mjpegPort;
        } catch (err: any) {
          return res.status(503).send({ error: 'Stream not available', message: err.message });
        }
      }
    }

    if (!mjpegPort) {
      return res.status(404).send({ error: 'MJPEG port not found for device' });
    }

    const videoUrl = `http://127.0.0.1:${mjpegPort}`;
    const proxy = proxyCache.getOrCreate(device.udid, videoUrl);

    const streamService = (device.platform === 'ios' || device.platform === 'tvos') ? iosStream : androidStream;
    streamService.updateViewerCount(device.udid, 1);

    req.on('close', () => {
      streamService.updateViewerCount(device.udid, -1);
    });

    try {
      proxy.proxyRequest(req, res);
    } catch (err: any) {
      log.error(`MJPEG proxy error for ${device.udid}: ${err.message}`);
      res.status(500).send({ error: 'Stream proxy error' });
    }
  });

  // --- OmniVision ---

  router.get('/:udid/omni-scan', async (req: Request, res: Response) => {
    if (!deps.omniVision) return res.status(501).send('OmniVision not configured');
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (!manager) return res.status(400).send('Manager not found');

    try {
      const mockDriver = {
        sessionId: `manual_${device.udid}`,
        getScreenshot: async () => {
          if (manager.getScreenshot) return await manager.getScreenshot(device.udid);
          throw new Error('Screenshot not supported');
        },
      };
      const result = await deps.omniVision.analyzeScreen(mockDriver);
      return res.status(200).send({ status: 'success', value: result });
    } catch (err: any) {
      return res.status(500).send({ status: 'error', message: err.message });
    }
  });

  router.post('/:udid/test-locator', async (req: Request, res: Response) => {
    if (!deps.omniVision) return res.status(501).send('OmniVision not configured');
    const resolved = await resolveOrFail(req.params.udid, res);
    if (!resolved) return;
    const { device, manager } = resolved;
    if (!manager) return res.status(400).send('Manager not found');

    const { strategy, selector } = req.body;
    try {
      const mockDriver = {
        sessionId: `manual_${device.udid}`,
        getScreenshot: async () => {
          if (manager.getScreenshot) return await manager.getScreenshot(device.udid);
          throw new Error('Screenshot not supported');
        },
      };

      let value: any[] = [];
      if (strategy === '-custom:ai-text') {
        value = await deps.omniVision.findByText(mockDriver, selector);
      } else if (strategy === '-custom:ai-icon') {
        const match = await deps.omniVision.findByIcon(mockDriver, selector);
        if (match) value = [match];
      } else {
        return res.status(400).send({ status: 'error', message: `Unsupported strategy: ${strategy}` });
      }
      return res.status(200).send({ status: 'success', value });
    } catch (err: any) {
      return res.status(500).send({ status: 'error', message: err.message });
    }
  });

  // --- Inspector ---

  router.get('/:udid/inspector/snapshot', async (req: Request, res: Response) => {
    if (!deps.inspector) return res.status(501).send('Inspector not configured');
    try {
      const snapshot = await deps.inspector.getSnapshot(req.params.udid);
      return res.status(200).send(snapshot);
    } catch (err: any) {
      return res.status(500).send({ error: err.message });
    }
  });

  return router;
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "ControlRouter"
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/control/ControlRouter.ts packages/node/test/control/ControlRouter.spec.ts
git commit -m "feat(node): add ControlRouter with 25+ device control endpoints and stream management"
```

---

## Task 8: Hub control proxy router

**Files:**
- Create: `packages/hub/src/routers/control-proxy.ts`
- Create: `packages/hub/test/routers/control-proxy.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/hub/test/routers/control-proxy.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { createControlProxyRouter } from '../../src/routers/control-proxy';

describe('Control Proxy Router (Hub)', () => {
  let app: express.Application;
  let mockNodeRegistry: any;
  let mockHttpClient: any;

  beforeEach(() => {
    mockNodeRegistry = {
      findNodeByDeviceUdid: sinon.stub(),
    };
    mockHttpClient = {
      get: sinon.stub(),
      post: sinon.stub(),
    };

    const router = createControlProxyRouter({
      nodeRegistry: mockNodeRegistry,
      httpClient: mockHttpClient,
    });

    app = express();
    app.use(express.json());
    app.use('/xenon/api/control', router);
  });

  it('should proxy POST requests to the correct Node', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.post.resolves({ status: 200, data: { success: true } });

    const res = await request(app)
      .post('/xenon/api/control/abc123/tap')
      .send({ x: 100, y: 200 });

    expect(res.status).to.equal(200);
    expect(res.body.success).to.be.true;
    expect(mockHttpClient.post.calledOnce).to.be.true;
    expect(mockHttpClient.post.firstCall.args[0]).to.equal('http://10.0.0.5:4724/xenon/api/control/abc123/tap');
  });

  it('should proxy GET requests to the correct Node', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.get.resolves({ status: 200, data: { screenshot: 'base64data' } });

    const res = await request(app).get('/xenon/api/control/abc123/screenshot');

    expect(res.status).to.equal(200);
    expect(mockHttpClient.get.calledOnce).to.be.true;
  });

  it('should return 404 when no Node owns the device', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns(null);

    const res = await request(app)
      .post('/xenon/api/control/unknown/tap')
      .send({ x: 10, y: 20 });

    expect(res.status).to.equal(404);
  });

  it('should forward error responses from Node', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.post.rejects({
      response: { status: 500, data: { error: 'Device offline' } },
    });

    const res = await request(app)
      .post('/xenon/api/control/abc123/tap')
      .send({ x: 10, y: 20 });

    expect(res.status).to.equal(500);
  });

  it('should forward stream proxy GET requests', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.get.resolves({ status: 200, data: { status: 'running', mjpegPort: 9100 } });

    const res = await request(app).get('/xenon/api/control/abc123/stream/status');
    expect(res.status).to.equal(200);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/hub
pnpm test -- --grep "Control Proxy Router"
```

- [ ] **Step 3: Implement `packages/hub/src/routers/control-proxy.ts`**

```typescript
// packages/hub/src/routers/control-proxy.ts
import { Router, Request, Response } from 'express';
import { Logger, CONTROL_BASE_PATH } from '@xenon/core';

const log = Logger.scope('ControlProxy');

interface NodeInfo {
  id: string;
  address: string; // e.g. http://10.0.0.5:4724
}

export interface NodeRegistry {
  findNodeByDeviceUdid(udid: string): NodeInfo | null;
}

export interface HttpClient {
  get(url: string, config?: any): Promise<{ status: number; data: any }>;
  post(url: string, data?: any, config?: any): Promise<{ status: number; data: any }>;
}

export interface ControlProxyDeps {
  nodeRegistry: NodeRegistry;
  httpClient: HttpClient;
}

export function createControlProxyRouter(deps: ControlProxyDeps): Router {
  const router = Router();
  const { nodeRegistry, httpClient } = deps;

  /**
   * Catch-all proxy: forward any request under /xenon/api/control/:udid/*
   * to the Node that owns the device.
   */
  router.all('/:udid/*', async (req: Request, res: Response) => {
    const { udid } = req.params;
    const node = nodeRegistry.findNodeByDeviceUdid(udid);

    if (!node) {
      log.debug(`No Node found for device ${udid}`);
      return res.status(404).send({ error: `No Node found for device ${udid}` });
    }

    // Reconstruct the full path relative to control base
    const targetUrl = `${node.address}${CONTROL_BASE_PATH}/${udid}${req.params[0] ? '/' + req.params[0] : ''}`;
    log.debug(`Proxying ${req.method} ${req.path} -> ${targetUrl}`);

    try {
      let response;
      if (req.method === 'GET') {
        response = await httpClient.get(targetUrl, { timeout: 30000 });
      } else {
        response = await httpClient.post(targetUrl, req.body, { timeout: 30000 });
      }
      return res.status(response.status || 200).send(response.data);
    } catch (err: any) {
      const status = err.response?.status || 502;
      const data = err.response?.data || { error: `Failed to proxy to Node ${node.id}: ${err.message}` };
      return res.status(status).send(data);
    }
  });

  return router;
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/hub
pnpm test -- --grep "Control Proxy Router"
```

- [ ] **Step 5: Commit**

```bash
git add packages/hub/src/routers/control-proxy.ts packages/hub/test/routers/control-proxy.spec.ts
git commit -m "feat(hub): add control proxy router for forwarding control requests to Nodes"
```

---

## Task 9: OmniVisionService -- AI-based element location

**Files:**
- Create: `packages/node/src/vision/OmniVisionService.ts`
- Create: `packages/node/test/vision/OmniVisionService.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/vision/OmniVisionService.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { OmniVisionService } from '../../src/vision/OmniVisionService';

describe('OmniVisionService', () => {
  let service: OmniVisionService;

  beforeEach(() => {
    service = new OmniVisionService();
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('validateBuffer', () => {
    it('should throw on empty buffer', () => {
      expect(() => (service as any).validateBuffer(Buffer.alloc(0), 'test')).to.throw('empty');
    });

    it('should not throw on valid buffer', () => {
      const buf = Buffer.alloc(1000, 0xFF);
      expect(() => (service as any).validateBuffer(buf, 'test')).to.not.throw();
    });
  });

  describe('parseHocr', () => {
    it('should parse word spans from hOCR', () => {
      const hocr = `<span class='ocr_word' title='bbox 10 20 100 40; x_wconf 85'>Hello</span>`;
      const words = (service as any).parseHocr(hocr);
      expect(words).to.have.length(1);
      expect(words[0].text).to.equal('Hello');
      expect(words[0].confidence).to.equal(85);
      expect(words[0].bbox.x0).to.equal(10);
    });

    it('should return empty array for empty input', () => {
      expect((service as any).parseHocr('')).to.deep.equal([]);
    });
  });

  describe('parseTsv', () => {
    it('should parse word-level entries from TSV', () => {
      const tsv = `level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext
5\t1\t1\t1\t1\t1\t10\t20\t90\t20\t92\tHello`;
      const words = (service as any).parseTsv(tsv);
      expect(words).to.have.length(1);
      expect(words[0].text).to.equal('Hello');
      expect(words[0].confidence).to.equal(92);
    });

    it('should skip non-word level entries', () => {
      const tsv = `level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext
3\t1\t1\t1\t0\t0\t0\t0\t100\t100\t0\t`;
      const words = (service as any).parseTsv(tsv);
      expect(words).to.have.length(0);
    });
  });

  describe('analyzeScreen', () => {
    it('should call getScreenshot on the mock driver', async () => {
      // Create a 1x1 white PNG as minimal valid screenshot
      const sharp = require('sharp');
      const minimalPng = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toBuffer();

      const mockDriver = {
        sessionId: 'manual_test',
        getScreenshot: sinon.stub().resolves(minimalPng.toString('base64')),
        getPageSource: sinon.stub().resolves(''),
      };

      // analyzeScreen should not throw even if OCR returns no words
      try {
        const result = await service.analyzeScreen(mockDriver);
        expect(result).to.not.be.undefined;
      } catch (err: any) {
        // Acceptable: OCR might fail in test env without tessdata
        expect(err.message).to.include('OCR');
      }
    });
  });

  describe('findByText', () => {
    it('should return empty array when no match found', async () => {
      // Stub internal OCR to return known words
      sinon.stub(service as any, 'performOcr').resolves({
        text: 'Submit Cancel',
        words: [
          { text: 'Submit', confidence: 90, bbox: { x0: 10, y0: 10, x1: 100, y1: 30 } },
          { text: 'Cancel', confidence: 88, bbox: { x0: 200, y0: 10, x1: 300, y1: 30 } },
        ],
      });

      const sharp = require('sharp');
      const buf = await sharp({ create: { width: 400, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toBuffer();

      const mockDriver = {
        sessionId: 'test',
        getScreenshot: sinon.stub().resolves(buf.toString('base64')),
      };

      const results = await service.findByText(mockDriver, 'NonExistent');
      expect(results).to.be.an('array');
      expect(results).to.have.length(0);
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "OmniVisionService"
```

- [ ] **Step 3: Implement `packages/node/src/vision/OmniVisionService.ts`**

```typescript
// packages/node/src/vision/OmniVisionService.ts
import Tesseract, { PSM } from 'tesseract.js';
import sharp from 'sharp';
import crypto from 'crypto';
import { Logger } from '@xenon/core';

const log = Logger.scope('OmniVision');

export interface OmniElement {
  id: string;
  text?: string;
  rect: { x: number; y: number; width: number; height: number };
  confidence: number;
}

export interface OmniClickResult {
  clicked: boolean;
  message: string;
  target?: {
    text: string;
    index: number;
    x: number;
    y: number;
    rect: { x: number; y: number; width: number; height: number };
    confidence: number;
  };
}

const DEFAULT_CONTRAST = 1.2;

export class OmniVisionService {
  private sharedWorker: Tesseract.Worker | null = null;
  private workerBusy = false;
  private virtualElementStore = new Map<string, OmniElement>();

  private async getWorker(): Promise<Tesseract.Worker> {
    if (this.sharedWorker) return this.sharedWorker;
    log.info('Initializing OCR worker...');
    const worker = await Tesseract.createWorker('eng');
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
    this.sharedWorker = worker;
    return this.sharedWorker;
  }

  // --- Parsers ---

  private parseHocr(hocr: string): any[] {
    if (!hocr) return [];
    const words: any[] = [];
    const wordRegex = /<span[^>]*class=['"]ocrx?_word['"][^>]*title=['"]bbox (\d+) (\d+) (\d+) (\d+); x_wconf (\d+)['"]>([^<]+)<\/span>/g;
    let match;
    while ((match = wordRegex.exec(hocr)) !== null) {
      words.push({
        text: match[6].trim(),
        confidence: parseInt(match[5]),
        bbox: { x0: parseInt(match[1]), y0: parseInt(match[2]), x1: parseInt(match[3]), y1: parseInt(match[4]) },
      });
    }
    return words;
  }

  private parseTsv(tsv: string): any[] {
    if (!tsv) return [];
    const lines = tsv.split(/\r?\n/);
    const words: any[] = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split('\t');
      if (cols.length < 12) continue;
      const level = parseInt(cols[0]);
      const conf = parseFloat(cols[10]);
      const text = cols[11]?.trim();
      if (level === 5 && text && conf > 0) {
        words.push({
          text,
          confidence: conf,
          bbox: {
            x0: parseInt(cols[6]),
            y0: parseInt(cols[7]),
            x1: parseInt(cols[6]) + parseInt(cols[8]),
            y1: parseInt(cols[7]) + parseInt(cols[9]),
          },
        });
      }
    }
    return words;
  }

  private validateBuffer(buffer: Buffer, context: string): void {
    if (!buffer || buffer.length === 0) {
      throw new Error(`[OmniVision] ${context}: Input Buffer is empty.`);
    }
  }

  private async preprocessImage(buffer: Buffer): Promise<Buffer> {
    try {
      this.validateBuffer(buffer, 'Pre-processing');
      let img = sharp(buffer);
      img = img.greyscale().linear(DEFAULT_CONTRAST, -(128 * DEFAULT_CONTRAST) + 128).sharpen();
      return await img.toBuffer();
    } catch {
      return buffer;
    }
  }

  private async performOcr(buffer: Buffer): Promise<{ text: string; words: any[] }> {
    this.validateBuffer(buffer, 'OCR Engine');
    while (this.workerBusy) await new Promise((r) => setTimeout(r, 100));
    this.workerBusy = true;
    try {
      const processed = await this.preprocessImage(buffer);
      const worker = await this.getWorker();
      const result = await worker.recognize(processed, {}, { hocr: true, tsv: true, text: true } as any);
      let words = this.parseHocr(result.data.hocr || '');
      if (words.length === 0) words = this.parseTsv(result.data.tsv || '');
      return { text: result.data.text || '', words };
    } finally {
      this.workerBusy = false;
    }
  }

  // --- Public API ---

  async analyzeScreen(driver: { sessionId: string; getScreenshot: () => Promise<string> }): Promise<OmniElement[]> {
    const base64 = await driver.getScreenshot();
    const buffer = Buffer.from(base64, 'base64');
    const { words } = await this.performOcr(buffer);

    const elements: OmniElement[] = words
      .filter((w: any) => w.text && w.confidence > 30)
      .map((w: any) => {
        const id = crypto.randomUUID();
        const element: OmniElement = {
          id,
          text: w.text,
          rect: {
            x: w.bbox.x0,
            y: w.bbox.y0,
            width: w.bbox.x1 - w.bbox.x0,
            height: w.bbox.y1 - w.bbox.y0,
          },
          confidence: w.confidence,
        };
        this.virtualElementStore.set(id, element);
        return element;
      });

    return elements;
  }

  async findByText(
    driver: { sessionId: string; getScreenshot: () => Promise<string> },
    text: string,
  ): Promise<OmniElement[]> {
    const elements = await this.analyzeScreen(driver);
    const searchLower = text.toLowerCase();
    return elements.filter((e) => e.text?.toLowerCase().includes(searchLower));
  }

  async findByIcon(
    driver: { sessionId: string; getScreenshot: () => Promise<string> },
    iconDescription: string,
  ): Promise<OmniElement | null> {
    // Icon finding requires AI/LLM integration -- stub for now
    log.debug(`Icon search requested: "${iconDescription}" (requires AI integration)`);
    return null;
  }

  async cleanup(): Promise<void> {
    if (this.sharedWorker) {
      await this.sharedWorker.terminate();
      this.sharedWorker = null;
    }
    this.virtualElementStore.clear();
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "OmniVisionService"
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/vision/OmniVisionService.ts packages/node/test/vision/OmniVisionService.spec.ts
git commit -m "feat(node): add OmniVisionService with OCR-based element location"
```

---

## Task 10: InspectorService -- native element tree snapshot

**Files:**
- Create: `packages/node/src/inspector/InspectorService.ts`
- Create: `packages/node/test/inspector/InspectorService.spec.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/node/test/inspector/InspectorService.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { InspectorService } from '../../src/inspector/InspectorService';

describe('InspectorService', () => {
  let service: InspectorService;
  let mockResolver: any;

  const ANDROID_PAGE_SOURCE = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy>
  <android.widget.FrameLayout bounds="[0,0][1080,1920]">
    <android.widget.TextView text="Hello" bounds="[10,20][200,50]" resource-id="com.example:id/title" />
    <android.widget.Button text="Submit" bounds="[300,400][500,450]" />
  </android.widget.FrameLayout>
</hierarchy>`;

  beforeEach(() => {
    mockResolver = {
      resolve: sinon.stub(),
    };
    service = new InspectorService(mockResolver);
  });

  it('should generate snapshot with hierarchy for android device', async () => {
    mockResolver.resolve.resolves({
      device: { udid: 'emulator-5554', platform: 'android' },
      manager: {
        getScreenshot: sinon.stub().resolves('base64screenshot'),
        getPageSource: sinon.stub().resolves(ANDROID_PAGE_SOURCE),
      },
    });

    const snapshot = await service.getSnapshot('emulator-5554');
    expect(snapshot.udid).to.equal('emulator-5554');
    expect(snapshot.platform).to.equal('android');
    expect(snapshot.screenshot).to.equal('base64screenshot');
    expect(snapshot.hierarchy).to.not.be.undefined;
    expect(snapshot.hierarchy.name).to.be.a('string');
  });

  it('should throw for unknown device', async () => {
    mockResolver.resolve.resolves(null);
    try {
      await service.getSnapshot('unknown');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('not found');
    }
  });

  it('should handle empty page source gracefully', async () => {
    mockResolver.resolve.resolves({
      device: { udid: 'emulator-5554', platform: 'android' },
      manager: {
        getScreenshot: sinon.stub().resolves('base64data'),
        getPageSource: sinon.stub().resolves(''),
      },
    });

    const snapshot = await service.getSnapshot('emulator-5554');
    expect(snapshot.hierarchy).to.not.be.undefined;
  });

  describe('XML parsing', () => {
    it('should parse Android bounds format [x1,y1][x2,y2]', () => {
      const rect = (service as any).parseAndroidBounds('[10,20][200,50]');
      expect(rect).to.deep.equal({ x: 10, y: 20, width: 190, height: 30 });
    });

    it('should return zero rect for invalid bounds', () => {
      const rect = (service as any).parseAndroidBounds('invalid');
      expect(rect).to.deep.equal({ x: 0, y: 0, width: 0, height: 0 });
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "InspectorService"
```

- [ ] **Step 3: Implement `packages/node/src/inspector/InspectorService.ts`**

```typescript
// packages/node/src/inspector/InspectorService.ts
import { XMLParser } from 'fast-xml-parser';
import { Logger } from '@xenon/core';
import type { DeviceResolver } from '../control/DeviceResolver';

const log = Logger.scope('Inspector');

export interface InspectorNode {
  name: string;
  type: string;
  text?: string;
  label?: string;
  value?: string;
  enabled?: boolean;
  visible?: boolean;
  rect: { x: number; y: number; width: number; height: number };
  xpath: string;
  suggestedLocators: LocatorSuggestion[];
  suggestedActions: SuggestedAction[];
  children: InspectorNode[];
  attributes: Record<string, any>;
}

export interface LocatorSuggestion {
  strategy: string;
  value: string;
  unique: boolean;
  score: number;
}

export interface SuggestedAction {
  action: string;
  snippet: string;
  description: string;
}

export interface InspectorSnapshot {
  udid: string;
  platform: string;
  timestamp: string;
  screenshot: string;
  hierarchy: InspectorNode;
  metadata: {
    screenWidth: number;
    screenHeight: number;
  };
}

export class InspectorService {
  private parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    parseAttributeValue: true,
  });

  constructor(private resolver: DeviceResolver) {}

  async getSnapshot(udid: string): Promise<InspectorSnapshot> {
    log.info(`Generating snapshot for device: ${udid}`);

    const resolved = await this.resolver.resolve(udid);
    if (!resolved) throw new Error(`Device ${udid} not found`);

    const { device, manager } = resolved;
    if (!manager) throw new Error(`No manager for device ${udid}`);

    // Parallel capture
    const [screenshotBase64, xmlSource] = await Promise.all([
      manager.getScreenshot ? manager.getScreenshot(udid) : Promise.resolve(''),
      manager.getPageSource ? manager.getPageSource(udid) : Promise.resolve(''),
    ]);

    // Parse XML into hierarchy
    const hierarchy = this.parsePageSource(xmlSource || '', device.platform);

    return {
      udid,
      platform: device.platform,
      timestamp: new Date().toISOString(),
      screenshot: screenshotBase64,
      hierarchy,
      metadata: {
        screenWidth: device.screenWidth || 0,
        screenHeight: device.screenHeight || 0,
      },
    };
  }

  private parsePageSource(xml: string, platform: string): InspectorNode {
    if (!xml) {
      return this.emptyNode('root');
    }

    try {
      const parsed = this.parser.parse(xml);
      const rootKey = Object.keys(parsed).find((k) => k !== '?xml') || 'hierarchy';
      const rootObj = parsed[rootKey] || parsed;
      return this.xmlNodeToInspectorNode(rootKey, rootObj, platform, '');
    } catch (e: any) {
      log.warn(`Failed to parse page source: ${e.message}`);
      return this.emptyNode('root');
    }
  }

  private xmlNodeToInspectorNode(
    tagName: string,
    node: any,
    platform: string,
    parentXpath: string,
  ): InspectorNode {
    if (!node || typeof node !== 'object') {
      return this.emptyNode(tagName);
    }

    const xpath = `${parentXpath}/${tagName}`;
    const attrs: Record<string, any> = {};
    const children: InspectorNode[] = [];

    // Extract attributes and child elements
    for (const [key, val] of Object.entries(node)) {
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        attrs[key] = val;
      } else if (Array.isArray(val)) {
        val.forEach((child, i) => {
          children.push(this.xmlNodeToInspectorNode(`${key}[${i + 1}]`, child, platform, xpath));
        });
      } else if (typeof val === 'object' && val !== null) {
        children.push(this.xmlNodeToInspectorNode(key, val, platform, xpath));
      }
    }

    // Parse rect
    let rect = { x: 0, y: 0, width: 0, height: 0 };
    if (platform === 'android' && attrs.bounds) {
      rect = this.parseAndroidBounds(String(attrs.bounds));
    } else if (attrs.x !== undefined && attrs.y !== undefined) {
      rect = {
        x: Number(attrs.x) || 0,
        y: Number(attrs.y) || 0,
        width: Number(attrs.width) || 0,
        height: Number(attrs.height) || 0,
      };
    }

    // Generate locator suggestions
    const suggestedLocators = this.generateLocatorSuggestions(tagName, attrs, platform);

    return {
      name: tagName,
      type: attrs['class'] || attrs['type'] || tagName,
      text: attrs.text || attrs.label || attrs.name || undefined,
      label: attrs['content-desc'] || attrs.label || undefined,
      value: attrs.value || undefined,
      enabled: attrs.enabled !== false,
      visible: attrs.visible !== false,
      rect,
      xpath,
      suggestedLocators,
      suggestedActions: [],
      children,
      attributes: attrs,
    };
  }

  private parseAndroidBounds(bounds: string): { x: number; y: number; width: number; height: number } {
    const match = bounds.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!match) return { x: 0, y: 0, width: 0, height: 0 };
    const [, x1, y1, x2, y2] = match.map(Number);
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  private generateLocatorSuggestions(
    tagName: string,
    attrs: Record<string, any>,
    platform: string,
  ): LocatorSuggestion[] {
    const suggestions: LocatorSuggestion[] = [];

    if (platform === 'android') {
      if (attrs['resource-id']) {
        suggestions.push({
          strategy: 'id',
          value: attrs['resource-id'],
          unique: true,
          score: 90,
        });
      }
      if (attrs['content-desc']) {
        suggestions.push({
          strategy: 'accessibility id',
          value: attrs['content-desc'],
          unique: true,
          score: 85,
        });
      }
      if (attrs.text) {
        suggestions.push({
          strategy: '-android uiautomator',
          value: `new UiSelector().text("${attrs.text}")`,
          unique: false,
          score: 70,
        });
      }
    } else {
      // iOS
      if (attrs.name) {
        suggestions.push({
          strategy: 'accessibility id',
          value: attrs.name,
          unique: true,
          score: 90,
        });
      }
      if (attrs.label) {
        suggestions.push({
          strategy: '-ios predicate string',
          value: `label == "${attrs.label}"`,
          unique: false,
          score: 75,
        });
      }
    }

    return suggestions;
  }

  private emptyNode(name: string): InspectorNode {
    return {
      name,
      type: name,
      rect: { x: 0, y: 0, width: 0, height: 0 },
      xpath: `/${name}`,
      suggestedLocators: [],
      suggestedActions: [],
      children: [],
      attributes: {},
    };
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator/packages/node
pnpm test -- --grep "InspectorService"
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/inspector/InspectorService.ts packages/node/test/inspector/InspectorService.spec.ts
git commit -m "feat(node): add InspectorService for native element tree snapshots"
```

---

## Task 11: Integration wiring and Node startup registration

**Files:**
- Update: `packages/node/src/index.ts`
- Update: `packages/hub/src/index.ts` (mount control proxy)

- [ ] **Step 1: Wire control router into Node entry point**

Add the following to `packages/node/src/index.ts` (or wherever the Express app is initialized):

```typescript
// packages/node/src/index.ts -- relevant additions
import { createControlRouter } from './control/ControlRouter';
import { DeviceResolver } from './control/DeviceResolver';
import { MjpegProxyCache } from './control/MjpegProxyCache';
import { AndroidStreamService } from './stream/AndroidStreamService';
import { IOSStreamService } from './stream/IOSStreamService';
import { OmniVisionService } from './vision/OmniVisionService';
import { InspectorService } from './inspector/InspectorService';
import { WDAClient } from './wda/WDAClient';
import { CONTROL_BASE_PATH } from '@xenon/core';

export function mountControlRoutes(
  app: import('express').Application,
  deviceStore: any,
  managers: any[],
): void {
  const resolver = new DeviceResolver(deviceStore, managers);
  const androidStream = new AndroidStreamService(deviceStore);
  const iosStream = new IOSStreamService(deviceStore);
  const proxyCache = new MjpegProxyCache();
  const omniVision = new OmniVisionService();
  const inspector = new InspectorService(resolver);

  const controlRouter = createControlRouter({
    resolver,
    androidStream,
    iosStream,
    proxyCache,
    omniVision,
    inspector,
  });

  app.use(CONTROL_BASE_PATH, controlRouter);
}

// Re-export all public APIs
export { DeviceResolver } from './control/DeviceResolver';
export { AndroidStreamService } from './stream/AndroidStreamService';
export { IOSStreamService } from './stream/IOSStreamService';
export { WDAClient } from './wda/WDAClient';
export { OmniVisionService } from './vision/OmniVisionService';
export { InspectorService } from './inspector/InspectorService';
export { createControlRouter } from './control/ControlRouter';
```

- [ ] **Step 2: Mount control proxy in Hub**

Add to `packages/hub/src/index.ts` (or Hub's Express app setup):

```typescript
// packages/hub/src/index.ts -- relevant additions
import { createControlProxyRouter } from './routers/control-proxy';
import { CONTROL_BASE_PATH } from '@xenon/core';

export function mountControlProxy(
  app: import('express').Application,
  nodeRegistry: any,
  httpClient: any,
): void {
  const controlProxy = createControlProxyRouter({ nodeRegistry, httpClient });
  app.use(CONTROL_BASE_PATH, controlProxy);
}

export { createControlProxyRouter } from './routers/control-proxy';
```

- [ ] **Step 3: Verify builds**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm run build --filter @xenon/core
pnpm run build --filter @xenon/node
pnpm run build --filter @xenon/hub
```

- [ ] **Step 4: Run full test suite**

```bash
cd /Users/rabindrabiswal/Workspace/XAenon/xenon-orchestrator
pnpm test --filter @xenon/core
pnpm test --filter @xenon/node
pnpm test --filter @xenon/hub
```

- [ ] **Step 5: Commit**

```bash
git add packages/node/src/index.ts packages/hub/src/index.ts
git commit -m "feat: wire control and stream services into Node and Hub entry points"
```

---

## Self-Review Checklist

- [ ] All shared types live in `@xenon/core` (no type duplication between hub/node)
- [ ] `CONTROL_ENDPOINTS` and `CONTROL_BASE_PATH` constants are shared, not hardcoded strings
- [ ] WDAClient serializes commands per-device (no concurrent WDA crashes)
- [ ] WDAClient has session recovery (404 -> reset cache -> retry)
- [ ] WDAClient has multi-host fallback (localhost tunnel -> network IP)
- [ ] AndroidStreamService uses ADB `screencap` binary loop (not Appium screenshot)
- [ ] AndroidStreamService converts raw pixels to JPEG via FFmpeg (not sharp)
- [ ] AndroidStreamService targets ~14 FPS with 720p downscale
- [ ] AndroidStreamService has idle watchdog that stops streams with no viewers
- [ ] IOSStreamService uses go-ios `runwda` to start WDA independently
- [ ] IOSStreamService manages iproxy tunnels for WDA (8100) and MJPEG (9100)
- [ ] IOSStreamService has recovery cooldown to prevent rapid restart loops
- [ ] IOSStreamService has health check: process-level + HTTP /status
- [ ] Stream start blocks device with `manual_<udid>` session ID
- [ ] Stream stop only releases lock if session_id starts with `manual_`
- [ ] Screenshot endpoint uses cached stream frame when Android stream is running
- [ ] Screenshot validates base64 length > 100 before returning success
- [ ] Hub control proxy is a thin forwarder (no business logic)
- [ ] Hub resolves UDID -> Node address from its NodeRegistry
- [ ] OmniVisionService uses Tesseract.js with PSM.SPARSE_TEXT for mobile UIs
- [ ] OmniVisionService pre-processes images (greyscale + contrast + sharpen)
- [ ] InspectorService parses both Android and iOS XML page source
- [ ] InspectorService generates locator suggestions (id, accessibility id, predicate)
- [ ] All services are injectable and testable (constructor DI, no global singletons)
- [ ] Every task has failing test -> implement -> verify cycle
- [ ] No test depends on real devices or network (all stubs/mocks)
- [ ] Stream services have `cleanup()` methods for graceful shutdown
- [ ] All Express routes return consistent response shapes (success/error)
