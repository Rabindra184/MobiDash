import { createLogger } from '@xenon/core';

const log = createLogger('SessionHeartbeat');

export enum SessionHealthState {
  HEALTHY = 'HEALTHY',
  DEGRADED = 'DEGRADED',
  SUSPECT = 'SUSPECT',
  DEAD = 'DEAD',
}

export interface HealthCheckResult {
  isHealthy: boolean;
  errorType?: 'DEAD_DRIVER' | 'IDLE' | 'STALE' | 'ZOMBIE';
  message?: string;
}

export interface ActiveSessionInfo {
  sessionId: string;
  nodeSocketId: string;
}

interface SessionHeartbeatMonitorDeps {
  intervalMs: number;
  getActiveSessions: () => Promise<ActiveSessionInfo[]> | ActiveSessionInfo[];
  checkSessionHealth: (session: ActiveSessionInfo) => Promise<HealthCheckResult>;
  onSessionDead: (sessionId: string, reason: string) => Promise<void>;
  thresholdDegraded: number;
  thresholdSuspect: number;
  thresholdDead: number;
}

export class SessionHeartbeatMonitor {
  private readonly failureCounts: Map<string, number> = new Map();
  private timer: NodeJS.Timeout | null = null;
  private readonly deps: SessionHeartbeatMonitorDeps;

  constructor(deps: SessionHeartbeatMonitorDeps) {
    this.deps = deps;
  }

  start(): void {
    log.info(`Starting Session Heartbeat Monitor (interval: ${this.deps.intervalMs}ms)`);
    this.scheduleNext();
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(): void {
    this.timer = setTimeout(() => {
      this.checkAllSessions()
        .catch((err) => {
          log.error(`Heartbeat check cycle failed: ${err.message}`);
        })
        .finally(() => {
          if (this.timer !== null) {
            this.scheduleNext();
          }
        });
    }, this.deps.intervalMs);
  }

  getHealthState(_sessionId: string, failureCount: number): SessionHealthState {
    if (failureCount >= this.deps.thresholdDead) return SessionHealthState.DEAD;
    if (failureCount >= this.deps.thresholdSuspect) return SessionHealthState.SUSPECT;
    if (failureCount >= this.deps.thresholdDegraded) return SessionHealthState.DEGRADED;
    return SessionHealthState.HEALTHY;
  }

  private async checkAllSessions(): Promise<void> {
    const activeSessions = await this.deps.getActiveSessions();
    const activeIds = new Set(activeSessions.map((s) => s.sessionId));

    for (const sid of this.failureCounts.keys()) {
      if (!activeIds.has(sid)) {
        this.failureCounts.delete(sid);
      }
    }

    for (const session of activeSessions) {
      try {
        const result = await this.deps.checkSessionHealth(session);

        if (result.isHealthy) {
          const prevCount = this.failureCounts.get(session.sessionId) ?? 0;
          if (prevCount > 0) {
            log.info(`Session ${session.sessionId} recovered — resetting failure count`);
          }
          this.failureCounts.set(session.sessionId, 0);
          continue;
        }

        const count = (this.failureCounts.get(session.sessionId) ?? 0) + 1;
        this.failureCounts.set(session.sessionId, count);

        const state = this.getHealthState(session.sessionId, count);

        if (state === SessionHealthState.DEAD) {
          log.error(
            `Session ${session.sessionId} reached DEAD state after ${count} failures. ` +
              `Error: ${result.errorType} — ${result.message}`,
          );
          const reason = `Session terminal failure (${result.errorType}: ${result.message})`;
          await this.deps.onSessionDead(session.sessionId, reason);
          this.failureCounts.delete(session.sessionId);
        } else if (state === SessionHealthState.SUSPECT) {
          log.warn(
            `Session ${session.sessionId} is SUSPECT (${count}/${this.deps.thresholdDead}). ` +
              `Evidence: ${result.errorType} — ${result.message}`,
          );
        } else if (state === SessionHealthState.DEGRADED) {
          log.debug(
            `Session ${session.sessionId} is DEGRADED (${count}/${this.deps.thresholdDead}).`,
          );
        }
      } catch (err: any) {
        log.error(
          `Unexpected error checking health for session ${session.sessionId}: ${err.message}`,
        );
      }
    }
  }
}
