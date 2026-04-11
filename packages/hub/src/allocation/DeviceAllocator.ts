import AsyncLock           from 'async-lock';
import { createLogger }    from '@xenon/core';
import { metrics }         from '@opentelemetry/api';
import type { NodeRecord } from '../node-registry/NodeRecord';
import type { DeviceInfo } from '@xenon/core';

const log  = createLogger('DeviceAllocator');
const lock = new AsyncLock();

const meter           = metrics.getMeter('xenon-hub');
const allocationTimer = meter.createHistogram('session.allocation.duration_ms', {
  description: 'Time from session request to device locked (ms)',
  unit:        'ms',
});

export interface AllocationResult {
  allocated:     boolean;
  queued:        boolean;
  device?:       DeviceInfo;
  nodeSocketId?: string;
}

interface AllocatorDeps {
  getNodes: () => NodeRecord[];
}

export class DeviceAllocator {
  private readonly inflight: Set<string> = new Set();

  constructor(private readonly deps: AllocatorDeps) {}

  async allocate(
    sessionId:    string,
    capabilities: Record<string, unknown>
  ): Promise<AllocationResult> {
    const start = Date.now();
    return lock.acquire('allocate', async () => {
      const platform = this.platformFromCaps(capabilities);
      const version  = capabilities['appium:platformVersion'] as string | undefined;

      const requiredTags = Array.isArray(capabilities['xenon:tags'])
        ? (capabilities['xenon:tags'] as string[])
        : null;

      const nodes = this.deps.getNodes();
      for (const node of nodes) {
        if (node.isDead) continue;
        const device = node.devices.find((d) => {
          const asAny = d as any;
          if (d.status !== 'FREE') return false;
          if (this.inflight.has(d.udid)) return false;
          if (d.platform !== platform) return false;
          if (version && !d.version.startsWith(version)) return false;
          if (asAny.userBlocked === true) return false;
          if (asAny.reservedBy) return false;
          if (requiredTags && !this.matchesTags(asAny, requiredTags)) return false;
          return true;
        });
        if (device) {
          this.inflight.add(device.udid);
          log.info(`Allocated device ${device.udid} on node ${node.nodeId} for session ${sessionId}`);
          allocationTimer.record(Date.now() - start, { allocated: 'true' });
          return { allocated: true, queued: false, device, nodeSocketId: node.socketId };
        }
      }

      log.info(`No device available for session ${sessionId} — queued`);
      allocationTimer.record(Date.now() - start, { allocated: 'false' });
      return { allocated: false, queued: true };
    });
  }

  confirmBusy(udid: string): void {
    this.inflight.delete(udid);
  }

  release(udid: string): void {
    this.inflight.delete(udid);
  }

  private platformFromCaps(caps: Record<string, unknown>): 'ANDROID' | 'IOS' {
    const name = ((caps['platformName'] ?? '') as string).toLowerCase();
    return name === 'ios' ? 'IOS' : 'ANDROID';
  }

  private matchesTags(device: any, requiredTags: string[]): boolean {
    if (!device.tags) return false;
    try {
      const deviceTags = JSON.parse(device.tags) as string[];
      return requiredTags.every((t) => deviceTags.includes(t));
    } catch {
      return false;
    }
  }
}
