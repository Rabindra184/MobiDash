import { createLogger } from '@xenon/core';

const log = createLogger('QueueProcessor');

export interface PendingEntry {
  id:           number;
  capabilityId: string;
  capability:   string;
  createdAt:    number;
  timeoutAt?:   number | null;
}

export interface QueueSummary {
  total:      number;
  byPlatform: Record<string, { count: number; avgDurationMs: number }>;
}

export interface QueueStatus {
  position:             number;
  totalInQueue:         number;
  etaInMs:              number;
  platform:             string;
  matchedDevicesCount:  number;
  availableDevicesCount: number;
}

interface QueueProcessorDeps {
  intervalMs:                number;
  findExpiredEntries:        () => Promise<PendingEntry[]>;
  markPendingFailed:         (id: number) => Promise<void>;
  getAllPendingSessions:      () => Promise<PendingEntry[]>;
  getDeviceCountsByPlatform: (platform: string) => Promise<{ matched: number; available: number }>;
  getAverageSessionDuration: (platform: string) => Promise<number>;
}

export class QueueProcessor {
  private timer: NodeJS.Timeout | null = null;
  private readonly deps: QueueProcessorDeps;

  constructor(deps: QueueProcessorDeps) {
    this.deps = deps;
  }

  start(): void {
    log.info(`Starting QueueProcessor (interval: ${this.deps.intervalMs}ms)`);
    this.timer = setInterval(() => {
      this.processExpired().catch((err) => {
        log.error(`Queue timeout enforcement failed: ${err.message}`);
      });
    }, this.deps.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async processExpired(): Promise<void> {
    const expired = await this.deps.findExpiredEntries();
    if (expired.length === 0) return;

    log.info(`Found ${expired.length} expired queue entries — marking as FAILED`);
    for (const entry of expired) {
      try {
        await this.deps.markPendingFailed(entry.id);
        log.info(`Expired PendingSession ${entry.id} (capabilityId: ${entry.capabilityId})`);
      } catch (err: any) {
        log.error(`Failed to expire PendingSession ${entry.id}: ${err.message}`);
      }
    }
  }

  async getQueueSummary(): Promise<QueueSummary> {
    const allPending = await this.deps.getAllPendingSessions();
    const platformMap = new Map<string, PendingEntry[]>();

    for (const entry of allPending) {
      const platform = this.extractPlatform(entry.capability);
      if (!platformMap.has(platform)) {
        platformMap.set(platform, []);
      }
      platformMap.get(platform)!.push(entry);
    }

    const byPlatform: Record<string, { count: number; avgDurationMs: number }> = {};
    for (const [platform, entries] of platformMap) {
      const avgDurationMs = await this.deps.getAverageSessionDuration(platform);
      byPlatform[platform] = {
        count:         entries.length,
        avgDurationMs,
      };
    }

    return { total: allPending.length, byPlatform };
  }

  async getQueueStatus(capabilityId: string): Promise<QueueStatus | null> {
    const allPending = await this.deps.getAllPendingSessions();
    const sorted     = allPending.sort((a, b) => a.createdAt - b.createdAt);

    const index = sorted.findIndex((e) => e.capabilityId === capabilityId);
    if (index === -1) return null;

    const entry    = sorted[index];
    const platform = this.extractPlatform(entry.capability);

    const platformQueue = sorted.filter(
      (e) => this.extractPlatform(e.capability) === platform
    );
    const platformIndex = platformQueue.findIndex((e) => e.capabilityId === capabilityId);
    const position      = platformIndex + 1;

    const deviceCounts = await this.deps.getDeviceCountsByPlatform(platform);
    const avgDuration  = await this.deps.getAverageSessionDuration(platform);

    const matchedCount = Math.max(1, deviceCounts.matched);
    const etaInMs = deviceCounts.available > 0 && position === 1
      ? 0
      : Math.floor((position / matchedCount) * avgDuration);

    return {
      position,
      totalInQueue:          platformQueue.length,
      etaInMs,
      platform,
      matchedDevicesCount:   deviceCounts.matched,
      availableDevicesCount: deviceCounts.available,
    };
  }

  private extractPlatform(capabilityJson: string): string {
    try {
      const parsed = JSON.parse(capabilityJson);
      return (parsed.platformName ?? parsed.alwaysMatch?.platformName ?? 'any').toLowerCase();
    } catch {
      return 'any';
    }
  }
}
