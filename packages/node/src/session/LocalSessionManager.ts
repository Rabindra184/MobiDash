import { createLogger }      from '@xenon/core';
import type { HealingOrchestrator } from '@xenon/core';
import type { StreamManager }       from '../stream/StreamManager';
import { metrics } from '@opentelemetry/api';

const log = createLogger('LocalSessionManager');

const meter          = metrics.getMeter('xenon-node');
const healingCounter = meter.createCounter('healing.attempts', {
  description: 'Number of healing attempts per tier',
});

interface LocalSessionRecord {
  sessionId: string;
  udid:      string;
  platform:  'android' | 'ios';
  startedAt: number;
}

interface LocalSessionManagerDeps {
  orchestrator:  HealingOrchestrator;
  streamManager: StreamManager;
  appiumPort:    number;
}

export class LocalSessionManager {
  private readonly sessions: Map<string, LocalSessionRecord> = new Map();

  constructor(private readonly deps: LocalSessionManagerDeps) {}

  addSession(sessionId: string, udid: string, platform: 'android' | 'ios'): void {
    this.sessions.set(sessionId, { sessionId, udid, platform, startedAt: Date.now() });
    log.info(`Session added: ${sessionId} on ${udid}`);
  }

  endSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.deps.streamManager.stop(sessionId);
    log.info(`Session ended: ${sessionId}`);
  }

  getAppiumUrl(sessionId: string): string {
    return `http://localhost:${this.deps.appiumPort}/session/${sessionId}`;
  }

  async onFindElementFailed(
    sessionId:  string,
    selector:   string,
    pageSource: string
  ): Promise<{ healed: boolean; tier?: number; element?: unknown }> {
    const result = await this.deps.orchestrator.heal({ selector, sessionId, pageSource } as any);
    if ((result as any).healed && (result as any).tier) {
      healingCounter.add(1, { tier: String((result as any).tier), success: 'true' });
    } else {
      healingCounter.add(1, { tier: 'all', success: 'false' });
    }
    return result;
  }

  activeSessions(): number {
    return this.sessions.size;
  }
}
