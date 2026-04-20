// Ported from xenon/src/services/NetworkConditioningService.ts — no TypeDI.
//
// Applies network throttling / offline profiles to Android (via `adb shell svc`)
// and iOS simulators (via `xcrun simctl network`). Latency for command proxies
// is retrievable via `getLatency(sessionId)`. Real iOS devices are not
// supported — Apple's Network Link Conditioner requires a GUI gesture.

import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '@xenon/core';

const execFilePromise = promisify(execFile);
const log = createLogger('NetworkConditioning');

export type NetworkProfile = '4G' | '3G' | 'Edge' | 'Offline' | 'Normal';

export interface NetworkCondition {
  latencyMs: number;
  downloadKbps: number;
  uploadKbps: number;
}

const NETWORK_PROFILES: Record<NetworkProfile, NetworkCondition | null> = {
  Normal: null,
  '4G': { latencyMs: 20, downloadKbps: 15_000, uploadKbps: 7500 },
  '3G': { latencyMs: 100, downloadKbps: 2000, uploadKbps: 1000 },
  Edge: { latencyMs: 400, downloadKbps: 250, uploadKbps: 150 },
  Offline: { latencyMs: 0, downloadKbps: 0, uploadKbps: 0 },
};

export interface ConditioningTarget {
  udid: string;
  platform: 'android' | 'ios';
  isSimulator?: boolean;
}

export class NetworkConditioningService {
  private readonly active = new Map<string, NetworkProfile>();

  async applyProfile(
    sessionId: string,
    target: ConditioningTarget,
    profile: NetworkProfile,
  ): Promise<void> {
    log.info(`Applying network profile '${profile}' to session ${sessionId} on ${target.udid}`);
    this.active.set(sessionId, profile);

    if (target.platform === 'android') return this.applyAndroid(target.udid, profile);
    if (target.isSimulator) return this.applyIosSimulator(target.udid, profile);
  }

  getProfile(sessionId: string): NetworkProfile | undefined {
    return this.active.get(sessionId);
  }

  async reset(sessionId: string, target: ConditioningTarget): Promise<void> {
    if (!this.active.has(sessionId)) return;
    log.info(`Resetting network for session ${sessionId}`);
    this.active.delete(sessionId);
    if (target.platform === 'android') return this.applyAndroid(target.udid, 'Normal');
    if (target.isSimulator) return this.applyIosSimulator(target.udid, 'Normal');
  }

  getLatency(sessionId: string): number {
    const profile = this.active.get(sessionId);
    return profile ? (NETWORK_PROFILES[profile]?.latencyMs ?? 0) : 0;
  }

  private async applyAndroid(udid: string, profile: NetworkProfile): Promise<void> {
    try {
      if (profile === 'Offline') {
        await execFilePromise('adb', ['-s', udid, 'shell', 'svc', 'data', 'disable']);
        await execFilePromise('adb', ['-s', udid, 'shell', 'svc', 'wifi', 'disable']);
      } else if (profile === 'Normal') {
        await execFilePromise('adb', ['-s', udid, 'shell', 'svc', 'data', 'enable']);
        await execFilePromise('adb', ['-s', udid, 'shell', 'svc', 'wifi', 'enable']);
      }
      // Throttling (3G/Edge/4G latency) is applied by a command proxy, not adb.
    } catch (err: any) {
      log.warn(`Android conditioning failed for ${udid}: ${err.message}`);
    }
  }

  private async applyIosSimulator(udid: string, profile: NetworkProfile): Promise<void> {
    const status =
      profile === '3G'
        ? '3g'
        : profile === 'Edge'
          ? 'edge'
          : profile === 'Offline'
            ? 'off'
            : 'none';
    try {
      await execFilePromise('xcrun', ['simctl', 'network', udid, 'status', status]);
    } catch (err: any) {
      log.warn(`iOS sim conditioning failed for ${udid}: ${err.message}`);
    }
  }
}
