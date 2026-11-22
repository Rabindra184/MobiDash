// packages/hub/src/dashboard/DashboardEventHandler.ts
import { createLogger } from '@xenon/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { DashboardBroadcaster } from './DashboardBroadcaster';
import { MetricsService } from './services/metrics-service';
import { FailureAnalysisService } from './FailureAnalysisService';
import { getOrCreateNewBuild } from './services/session-service';

const log = createLogger('DashboardEventHandler');

export interface SessionStartedEvent {
  sessionId: string;
  buildName: string;
  deviceUdid: string;
  devicePlatform: string;
  deviceName: string;
  deviceVersion?: string;
  nodeId: string;
  desiredCapabilities?: string;
  sessionCapabilities?: string;
  hasLiveVideo?: boolean;
  videoRecordingEnabled?: boolean;
  isProfilingAvailable?: boolean;
  traceId?: string;
  name?: string;
  /** Owning organisation; the default organisation when absent (legacy callers). */
  organizationId?: string;
}

export interface CommandLogEntry {
  sessionId: string;
  commandName: string;
  body: string;
  response: string;
  isSuccess: boolean;
  isError: boolean;
  method: string;
  url: string;
  title?: string;
  subtitle?: string;
  screenshot?: string | null;
  isHealed?: boolean;
  originalSelector?: string | null;
  healedSelector?: string | null;
  healingConfidence?: number | null;
  spanId?: string;
  traceId?: string;
  duration?: number | null;
}

export class DashboardEventHandler {
  // Idempotency guard for onSessionStopped
  private stoppingSessionIds = new Set<string>();

  constructor(
    private prisma: any,
    private broadcaster: DashboardBroadcaster,
    private metrics: MetricsService,
    private failureAnalysis?: FailureAnalysisService,
  ) {}

  async onSessionStarted(event: SessionStartedEvent): Promise<void> {
    const build = await getOrCreateNewBuild(event.buildName || 'Default Build', this.prisma);

    const createData: any = {
      id: event.sessionId,
      build: build && build.id ? { connect: { id: build.id } } : undefined,
      name: event.name,
      desiredCapabilities: event.desiredCapabilities || '{}',
      sessionCapabilities: event.sessionCapabilities || '{}',
      nodeId: event.nodeId,
      hasLiveVideo: event.hasLiveVideo ?? false,
      videoRecordingEnabled: event.videoRecordingEnabled ?? false,
      isProfilingAvailable: event.isProfilingAvailable ?? false,
      deviceUdid: event.deviceUdid,
      devicePlatform: event.devicePlatform,
      deviceVersion: event.deviceVersion || '',
      deviceName: event.deviceName,
      traceId: event.traceId,
      status: 'running',
    };
    if (event.organizationId) createData.organizationId = event.organizationId;

    await this.prisma.session.create({ data: createData });

    this.broadcaster.emitSessionStarted(event.organizationId ?? DEFAULT_ORG_ID, {
      ...createData,
      status: 'running',
      build_name: event.buildName,
    } as any);

    await this.metrics.incrementSessionStart();
  }

  async onSessionStopped(
    sessionId: string,
    status?: string,
    failureReason?: string,
  ): Promise<void> {
    // Idempotency guard
    if (this.stoppingSessionIds.has(sessionId)) {
      log.info(`onSessionStopped already in progress for ${sessionId}. Skipping.`);
      return;
    }
    this.stoppingSessionIds.add(sessionId);

    try {
      const session = await this.prisma.session.findFirst({ where: { id: sessionId } });
      if (!session) {
        log.warn(`Session ${sessionId} not found in database`);
        return;
      }

      const updateData: any = {
        endTime: new Date(),
        hasLiveVideo: false,
      };

      if (status) {
        updateData.status = status;
        if (failureReason) updateData.failureReason = failureReason;
      } else if (session.status === 'running' || !session.status || session.status === 'unmarked') {
        // Determine status from command history
        const failedCommand = await this.prisma.sessionLog.findFirst({
          where: { sessionId, isError: true },
          orderBy: { createdAt: 'desc' },
        });

        if (failedCommand) {
          updateData.status = 'failed';
          updateData.failureReason = `Command failed: ${failedCommand.commandName}`;
        } else {
          updateData.status = 'success';
        }
      } else {
        updateData.status = session.status;
      }

      await this.prisma.session.update({
        where: { id: sessionId },
        data: updateData,
      });

      this.broadcaster.emitSessionStopped(session.organizationId ?? DEFAULT_ORG_ID, {
        id: sessionId,
        status: updateData.status,
        failure_reason: updateData.failureReason || session.failureReason,
      } as any);

      // Metrics
      if (updateData.status === 'success') {
        await this.metrics.incrementSessionSuccess();
      } else if (updateData.status === 'failed') {
        await this.metrics.incrementSessionFailure();

        // Async failure analysis (fire-and-forget)
        if (this.failureAnalysis) {
          this.failureAnalysis
            .analyzeSessionFailure(sessionId)
            .catch((err: any) =>
              log.warn(`Failure analysis skipped for ${sessionId}: ${err.message}`),
            );
        }
      }
    } finally {
      this.stoppingSessionIds.delete(sessionId);
    }
  }

  async onCommandLogged(entry: CommandLogEntry, orgId: string = DEFAULT_ORG_ID): Promise<void> {
    await this.prisma.sessionLog.create({ data: entry as any });

    this.broadcaster.emitSessionCommand(orgId, {
      ...entry,
      sessionId: entry.sessionId,
    } as any);

    // Healing metrics
    if (entry.isHealed) {
      await this.metrics.incrementHealingAttempt();
      if (entry.isSuccess) {
        await this.metrics.incrementHealingSuccess();
      }
    }
  }

  async onDebugLog(sessionId: string, message: string): Promise<void> {
    await this.prisma.log.create({
      data: {
        sessionId,
        logType: 'DEBUG',
        message,
      },
    });
  }

  onDeviceAdded(device: {
    udid: string;
    platform: string;
    organizationId?: string;
    [key: string]: any;
  }): void {
    this.broadcaster.emitDeviceAdded(device.organizationId ?? DEFAULT_ORG_ID, device as any);
  }

  onDeviceRemoved(device: { udid: string; organizationId?: string; [key: string]: any }): void {
    this.broadcaster.emitDeviceRemoved(device.organizationId ?? DEFAULT_ORG_ID, device as any);
  }

  onDeviceStatusChanged(device: {
    udid: string;
    organizationId?: string;
    [key: string]: any;
  }): void {
    this.broadcaster.emitDeviceStatusChanged(
      device.organizationId ?? DEFAULT_ORG_ID,
      device as any,
    );
  }
}
