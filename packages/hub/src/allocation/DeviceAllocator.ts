import AsyncLock           from 'async-lock';
import { createLogger }    from '@xenon/core';
import type { NodeRecord } from '../node-registry/NodeRecord';
import type { DeviceInfo } from '@xenon/core';

const log  = createLogger('DeviceAllocator');
const lock = new AsyncLock();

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
    return lock.acquire('allocate', async () => {
      const platform = this.platformFromCaps(capabilities);
      const version  = capabilities['appium:platformVersion'] as string | undefined;

      const nodes = this.deps.getNodes();
      for (const node of nodes) {
        if (node.isDead) continue;
        const device = node.devices.find(
          (d) =>
            d.status === 'FREE' &&
            !this.inflight.has(d.udid) &&
            d.platform === platform &&
            (version ? d.version.startsWith(version) : true)
        );
        if (device) {
          this.inflight.add(device.udid);
          log.info(`Allocated device ${device.udid} on node ${node.nodeId} for session ${sessionId}`);
          return { allocated: true, queued: false, device, nodeSocketId: node.socketId };
        }
      }

      log.info(`No device available for session ${sessionId} — queued`);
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
}
