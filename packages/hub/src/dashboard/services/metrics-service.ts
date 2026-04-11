import { createLogger } from '@xenon/core';

const log = createLogger('MetricsService');

export interface MetricsContext {
  activeSessions: number;
  totalDevices: number;
  busyDevices: number;
  offlineDevices: number;
}

export class MetricsService {
  constructor(private prisma: any) {}

  private async incrementMetric(name: string): Promise<void> {
    try {
      const existing = await this.prisma.webConfig.findUnique({
        where: { name },
      });
      const currentValue = existing ? parseInt(existing.value, 10) : 0;
      await this.prisma.webConfig.upsert({
        where: { name },
        update: { value: String(currentValue + 1) },
        create: { id: name, name, value: '1' },
      });
    } catch (error: any) {
      log.error(`Failed to increment ${name}: ${error.message}`);
    }
  }

  private async getMetric(name: string): Promise<number> {
    try {
      const config = await this.prisma.webConfig.findUnique({ where: { name } });
      return config ? parseInt(config.value, 10) : 0;
    } catch {
      return 0;
    }
  }

  async incrementSessionStart(): Promise<void> {
    await this.incrementMetric('metric_session_starts');
  }

  async incrementSessionSuccess(): Promise<void> {
    await this.incrementMetric('metric_session_successes');
  }

  async incrementSessionFailure(): Promise<void> {
    await this.incrementMetric('metric_session_failures');
  }

  async incrementHealingAttempt(): Promise<void> {
    await this.incrementMetric('metric_healing_attempts');
  }

  async incrementHealingSuccess(): Promise<void> {
    await this.incrementMetric('metric_healing_successes');
  }

  async resetAllMetrics(): Promise<void> {
    const metricNames = [
      'metric_session_starts',
      'metric_session_successes',
      'metric_session_failures',
      'metric_healing_attempts',
      'metric_healing_successes',
    ];
    for (const name of metricNames) {
      await this.prisma.webConfig.upsert({
        where: { name },
        update: { value: '0' },
        create: { id: name, name, value: '0' },
      });
    }
  }

  /**
   * Produces Prometheus-compatible text output for /metrics scraping.
   */
  async getMetrics(ctx: MetricsContext): Promise<string> {
    const [starts, successes, failures, healAttempts, healSuccesses] =
      await Promise.all([
        this.getMetric('metric_session_starts'),
        this.getMetric('metric_session_successes'),
        this.getMetric('metric_session_failures'),
        this.getMetric('metric_healing_attempts'),
        this.getMetric('metric_healing_successes'),
      ]);

    const lines = [
      '# HELP xenon_sessions_total Total number of sessions across all time',
      '# TYPE xenon_sessions_total counter',
      `xenon_sessions_total{status="started"} ${starts}`,
      `xenon_sessions_total{status="success"} ${successes}`,
      `xenon_sessions_total{status="failure"} ${failures}`,
      '',
      '# HELP xenon_sessions_active Current active sessions in the hub',
      '# TYPE xenon_sessions_active gauge',
      `xenon_sessions_active ${ctx.activeSessions}`,
      '',
      '# HELP xenon_devices_total Total managed devices in the fleet',
      '# TYPE xenon_devices_total gauge',
      `xenon_devices_total ${ctx.totalDevices}`,
      '',
      '# HELP xenon_devices_busy Current devices in active use',
      '# TYPE xenon_devices_busy gauge',
      `xenon_devices_busy ${ctx.busyDevices}`,
      '',
      '# HELP xenon_devices_offline Devices currently not reachable',
      '# TYPE xenon_devices_offline gauge',
      `xenon_devices_offline ${ctx.offlineDevices}`,
      '',
      '# HELP xenon_healing_total AI self-healing operations',
      '# TYPE xenon_healing_total counter',
      `xenon_healing_total{status="attempt"} ${healAttempts}`,
      `xenon_healing_total{status="success"} ${healSuccesses}`,
    ];

    return lines.join('\n') + '\n';
  }
}
