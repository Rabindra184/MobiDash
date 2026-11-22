import { createLogger } from '@xenon/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import type { AcquireResult } from '../lease/LeaseService';

const log = createLogger('SessionHistory');

/** Session statuses the dashboard understands. */
export type SessionResult = 'success' | 'failed';

/**
 * Writes the dashboard's `Session` rows for sessions on the v1 path: one row when a device is
 * granted, closed when the session ends or its lease runs out. History is best effort: a
 * failure to record never fails the session itself.
 */
export class SessionHistory {
  constructor(private readonly db: any) {}

  async started(
    sessionId: string,
    capabilities: Record<string, unknown>,
    granted: AcquireResult,
    /** The organisation of the session request; the row and its build are recorded there. */
    organizationId: string,
  ): Promise<void> {
    const { device } = granted;
    const buildName =
      typeof capabilities['xenon:build'] === 'string' ? capabilities['xenon:build'] : null;
    const name = typeof capabilities['xenon:name'] === 'string' ? capabilities['xenon:name'] : null;
    await this.record(sessionId, 'start', async () => {
      // Build ids are per organisation, so one organisation's build name never groups another's
      // runs. The default organisation keeps the id it had before organisations existed; the
      // other prefix differs before the name starts, so no build name can reach another's id.
      const buildId =
        organizationId === DEFAULT_ORG_ID
          ? `build:${buildName}`
          : `build@${organizationId}:${buildName}`;
      const build = buildName
        ? await this.db.build.upsert({
            where: { id: buildId },
            create: { id: buildId, name: buildName, organizationId },
            update: {},
          })
        : null;
      await this.db.session.upsert({
        where: { id: sessionId },
        create: {
          id: sessionId,
          organizationId,
          buildId: build?.id ?? null,
          name,
          status: 'running',
          desiredCapabilities: JSON.stringify(capabilities),
          sessionCapabilities: '{}',
          nodeId: device.nodeId ?? '',
          hasLiveVideo: false,
          videoRecordingEnabled: false,
          deviceUdid: device.udid,
          devicePlatform: device.platform ?? 'unknown',
          deviceVersion: device.sdk ?? '',
          deviceName: device.name,
          deviceInfo: JSON.stringify({ deviceId: device.id, host: device.host }),
        },
        update: {},
      });
    });
  }

  async ended(
    sessionId: string,
    result: SessionResult,
    reason: string | null = null,
  ): Promise<void> {
    await this.record(sessionId, 'end', async () => {
      // Only a running row is closed: a late or repeated end never rewrites a result.
      await this.db.session.updateMany({
        where: { id: sessionId, status: 'running' },
        data: {
          status: result,
          endTime: new Date(),
          failureReason: result === 'failed' ? reason : null,
        },
      });
    });
  }

  private async record(sessionId: string, what: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      log.warn(`Session ${sessionId}: could not record ${what} (${(err as Error).message})`);
    }
  }
}
