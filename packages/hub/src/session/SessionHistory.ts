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
/** One session in a listing: what ran, where, and how it ended. */
export interface SessionSummary {
  id: string;
  name: string | null;
  /** `running`, `success` or `failed`. */
  status: string;
  build: string | null;
  startedAt: string;
  endedAt: string | null;
  failureReason: string | null;
  device: { udid: string; name: string | null; platform: string; version: string };
  /** The session asked to be recorded and its Node was told to (ADR-0018). */
  recording: boolean;
}

export class SessionHistory {
  constructor(private readonly db: any) {}

  async started(
    sessionId: string,
    capabilities: Record<string, unknown>,
    granted: AcquireResult,
    /** The organisation of the session request; the row and its build are recorded there. */
    organizationId: string,
    options: { recording?: boolean } = {},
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
          videoRecordingEnabled: options.recording === true,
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

  /**
   * Sessions of one organisation that got a device, newest first. `before` continues a listing
   * from the `nextBefore` of the previous page.
   */
  async list(
    organizationId: string,
    options: { limit?: number; before?: Date } = {},
  ): Promise<{ sessions: SessionSummary[]; nextBefore: string | null }> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const rows: any[] = await this.db.session.findMany({
      where: {
        organizationId,
        ...(options.before && { startTime: { lt: options.before } }),
      },
      orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: { build: { select: { name: true } } },
    });
    const page = rows.slice(0, limit);
    return {
      sessions: page.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        build: row.build?.name ?? null,
        startedAt: row.startTime.toISOString(),
        endedAt: row.endTime ? row.endTime.toISOString() : null,
        failureReason: row.failureReason,
        device: {
          udid: row.deviceUdid,
          name: row.deviceName,
          platform: row.devicePlatform,
          version: row.deviceVersion,
        },
        recording: row.videoRecordingEnabled,
      })),
      nextBefore: rows.length > limit ? page[page.length - 1].startTime.toISOString() : null,
    };
  }

  private async record(sessionId: string, what: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      log.warn(`Session ${sessionId}: could not record ${what} (${(err as Error).message})`);
    }
  }
}
