import { createLogger } from '@xenon/core';

const log = createLogger('SessionRecovery');

export interface RecoverableSession {
  id:         string;
  nodeId:     string;
  deviceUdid: string;
  status:     string;
}

export interface RecoverySummary {
  total:     number;
  recovered: number;
  failed:    number;
}

interface SessionRecoveryDeps {
  findRunningSessions:  () => Promise<RecoverableSession[]>;
  pingNodeForSession:   (nodeId: string, sessionId: string) => Promise<boolean>;
  markSessionFailed:    (sessionId: string, reason: string) => Promise<void>;
  markSessionRecovered: (sessionId: string) => Promise<void>;
}

export class SessionRecovery {
  constructor(private readonly deps: SessionRecoveryDeps) {}

  async recover(): Promise<RecoverySummary> {
    log.info('Attempting to recover active sessions from database...');

    const activeSessions = await this.deps.findRunningSessions();

    if (activeSessions.length === 0) {
      log.info('No active sessions to recover.');
      return { total: 0, recovered: 0, failed: 0 };
    }

    log.info(`Found ${activeSessions.length} active sessions in database.`);

    let recovered = 0;
    let failed    = 0;

    for (const session of activeSessions) {
      try {
        const isAlive = await this.deps.pingNodeForSession(session.nodeId, session.id);

        if (isAlive) {
          await this.deps.markSessionRecovered(session.id);
          log.info(`Recovered session ${session.id} on node ${session.nodeId}`);
          recovered++;
        } else {
          const reason = 'Hub restarted, session unrecoverable — Node did not respond';
          await this.deps.markSessionFailed(session.id, reason);
          log.warn(`Session ${session.id}: Node ${session.nodeId} unresponsive. Marked as failed.`);
          failed++;
        }
      } catch (err: any) {
        const reason = `Hub restarted, recovery failed: ${err.message}`;
        await this.deps.markSessionFailed(session.id, reason);
        log.error(`Failed to recover session ${session.id}: ${err.message}`);
        failed++;
      }
    }

    log.info(`Session recovery complete. Recovered: ${recovered}, Failed: ${failed}`);
    return { total: activeSessions.length, recovered, failed };
  }
}
