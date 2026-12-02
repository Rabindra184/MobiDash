/**
 * CPU and memory of Appium sessions (docs/adr/0035): what Nodes send in `session.metrics`, kept one
 * row per batch, and read back in the Xenon plugin's shape.
 *
 * A batch is believed only for a session that ran on that device of that Node: the organisation
 * comes from the Node's row, never from the message, and the session through its ownership lease.
 * The last batch arrives just after the lease ends, so an ended lease is accepted for a short while.
 */
import { createLogger, type nodeProtocol } from '@xenon/core';
import type { SessionPerformance } from './SessionPerformance';
import { validPackageId } from '../apps/appIdentity';

const log = createLogger('session-metrics');

/** How long after its lease ends a session's last batch is still accepted. */
export const LATE_BATCH_MS = 2 * 60_000;
/** Rows one session may have: about 5.5 hours of batches every 10 s. */
export const MAX_BATCHES_PER_SESSION = 2_000;
export const SAMPLE_INTERVAL_MS = 2_000;
const SWEEP_EVERY_MS = 60 * 60_000;
const SWEEP_CHUNK = 5_000;

/** One sample as the plugin's `/sessions/:id/metrics` answers it. */
export interface MetricPoint {
  t: number;
  deviceCpu: number | null;
  deviceMemMb: number | null;
  deviceMemTotalMb: number | null;
  appCpu: number | null;
  appMemMb: number | null;
  app: string | null;
}

export interface SessionMetricsView {
  sessionId: string;
  platform: string | null;
  intervalMs: number;
  appId: string | null;
  series: { deviceCpu: boolean; deviceMem: boolean; appCpu: boolean; appMem: boolean };
  /** `sampling` while batches arrive, `stopped` after the last, `off` when there were none. */
  recording: 'sampling' | 'stopped' | 'off';
  samples: MetricPoint[];
}

export type IngestOutcome = 'stored' | 'unknown_device' | 'unknown_session' | 'full' | 'empty';

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export class SessionMetricsService {
  private readonly db: any;
  private readonly retentionDays: number;
  private readonly now: () => number;
  private readonly performance: SessionPerformance | null;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: {
    db: any;
    retentionDays?: number;
    now?: () => number;
    /** Rolls a session up and judges its limits when its last batch is stored. */
    performance?: SessionPerformance;
  }) {
    this.db = opts.db;
    this.retentionDays = opts.retentionDays ?? 30;
    this.now = opts.now ?? Date.now;
    this.performance = opts.performance ?? null;
  }

  async ingest(nodeId: string, batch: nodeProtocol.SessionMetricsPayload): Promise<IngestOutcome> {
    const node = await this.db.node.findUnique({
      where: { id: nodeId },
      select: { organizationId: true },
    });
    if (!node) return 'unknown_device';
    const organizationId: string = node.organizationId;
    const device = await this.db.device.findFirst({
      where: { nodeId, udid: batch.device_udid, organizationId },
      select: { id: true },
    });
    if (!device) return 'unknown_device';
    const lease = await this.db.deviceLease.findFirst({
      where: {
        organizationId,
        deviceId: device.id,
        kind: 'OWNERSHIP',
        ownerType: 'session',
        ownerId: batch.session_id,
        OR: [{ state: 'ACTIVE' }, { releasedAt: { gte: new Date(this.now() - LATE_BATCH_MS) } }],
      },
      select: { id: true },
    });
    if (!lease) return 'unknown_session';
    if (batch.samples.length === 0 && !batch.final) return 'empty';
    const stored = await this.db.sessionMetricBatch.count({
      where: { organizationId, sessionId: batch.session_id },
    });
    if (stored >= MAX_BATCHES_PER_SESSION) return 'full';

    // The Node's clock may be off; its samples are moved onto ours by when it sent them.
    const shift = this.now() - batch.sent_at;
    const samples: MetricPoint[] = batch.samples.map((s) => ({
      t: Math.round(s.at + shift),
      deviceCpu: num(s.device_cpu_pct),
      deviceMemMb: num(s.device_mem_mb),
      deviceMemTotalMb: num(s.device_mem_total_mb),
      appCpu: num(s.app_cpu_pct),
      appMemMb: num(s.app_mem_mb),
      app: s.app_id ?? null,
    }));
    const times = samples.map((s) => s.t);
    const at = times.length ? times : [this.now()];
    await this.db.sessionMetricBatch.create({
      data: {
        organizationId,
        sessionId: batch.session_id,
        deviceId: device.id,
        firstAt: new Date(Math.min(...at)),
        lastAt: new Date(Math.max(...at)),
        final: batch.final === true,
        samples,
      },
    });
    if (batch.final === true && this.performance) {
      // The sweep rolls it up later if this fails.
      await this.performance
        .summarize(organizationId, batch.session_id)
        .catch((err) =>
          log.warn(`performance of ${batch.session_id} not rolled up: ${err.message}`),
        );
    }
    return 'stored';
  }

  /** A session's samples after `after` (epoch ms); null for a session the organisation lacks. */
  async read(orgId: string, sessionId: string, after?: number): Promise<SessionMetricsView | null> {
    const known = await this.db.sessionRequest.findFirst({
      where: { id: sessionId, organizationId: orgId, kind: 'session' },
      select: { id: true },
    });
    if (!known) return null;
    const run = await this.db.session.findFirst({
      where: { id: sessionId, organizationId: orgId },
      select: { devicePlatform: true, endTime: true },
    });
    const rows: any[] = await this.db.sessionMetricBatch.findMany({
      where: {
        organizationId: orgId,
        sessionId,
        ...(after !== undefined ? { lastAt: { gt: new Date(after) } } : {}),
      },
      orderBy: { firstAt: 'asc' },
      select: { samples: true, final: true },
    });
    const all: MetricPoint[] = rows.flatMap((r) => (Array.isArray(r.samples) ? r.samples : []));
    const samples = all.filter((s) => after === undefined || s.t > after).sort((a, b) => a.t - b.t);
    // Over every batch, not only those after `after`.
    const [stored, finals] = await Promise.all([
      this.db.sessionMetricBatch.count({ where: { organizationId: orgId, sessionId } }),
      this.db.sessionMetricBatch.count({
        where: { organizationId: orgId, sessionId, final: true },
      }),
    ]);
    const ended = finals > 0 || Boolean(run?.endTime);
    const has = (k: keyof MetricPoint) => samples.some((s) => s[k] !== null);
    const appId = [...samples].reverse().find((s) => s.app)?.app ?? null;
    return {
      sessionId,
      platform: run?.devicePlatform ? String(run.devicePlatform).toLowerCase() : null,
      intervalMs: SAMPLE_INTERVAL_MS,
      appId,
      series: {
        deviceCpu: has('deviceCpu'),
        deviceMem: has('deviceMemMb'),
        appCpu: has('appCpu'),
        appMem: has('appMemMb'),
      },
      recording: stored === 0 ? 'off' : ended ? 'stopped' : 'sampling',
      samples,
    };
  }

  /** Delete batches older than the retention, in chunks; 0 keeps them forever. */
  async sweep(): Promise<number> {
    if (this.retentionDays === 0) return 0;
    const cutoff = new Date(this.now() - this.retentionDays * 86_400_000);
    let total = 0;
    for (;;) {
      const deleted: number = await this.db.$executeRaw`
        DELETE FROM session_metric_batches WHERE id IN (
          SELECT id FROM session_metric_batches WHERE received_at < ${cutoff} LIMIT ${SWEEP_CHUNK}
        )`;
      total += deleted;
      if (deleted < SWEEP_CHUNK) return total;
    }
  }

  start(): void {
    if (this.timer) return;
    const run = () =>
      this.sweep().catch((err) => log.warn(`metrics retention sweep failed: ${err.message}`));
    this.timer = setInterval(run, SWEEP_EVERY_MS);
    this.timer.unref();
    void run();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/**
 * What `automation.start` carries in `metrics` (docs/adr/0035): on unless the client sends
 * `xenon:metrics: false` (the plugin samples always). On Android the app is `appium:appPackage`
 * when it is a Java package name, else the Node follows the foreground app; on iOS it is
 * `appium:bundleId` when it is a bundle id, else the iPhone's device CPU only.
 */
export function metricsFor(
  requested: Record<string, unknown>,
  platform = '',
): { app_package?: string; app_bundle_id?: string } | null {
  if (requested['xenon:metrics'] === false) return null;
  if (platform.toLowerCase() === 'ios') {
    const bundle = requested['appium:bundleId'];
    return typeof bundle === 'string' && validPackageId('ios', bundle)
      ? { app_bundle_id: bundle }
      : {};
  }
  const pkg = requested['appium:appPackage'];
  return typeof pkg === 'string' && JAVA_PACKAGE.test(pkg) && pkg.length <= 255
    ? { app_package: pkg }
    : {};
}

/**
 * The app the Node stops when the session ends: `appium:appPackage` on Android when it is a plain
 * Java package name, `appium:bundleId` on iOS when it is a bundle id; nothing else reaches a shell.
 * With none on iOS, the Node stops the app in front instead. A crash of it is the session's own
 * (docs/adr/0058).
 */
export function sessionAppPackage(
  requested: Record<string, unknown>,
  platform: string,
): string | undefined {
  if (platform.toLowerCase() === 'ios') {
    const bundle = requested['appium:bundleId'];
    return typeof bundle === 'string' && validPackageId('ios', bundle) ? bundle : undefined;
  }
  const pkg = requested['appium:appPackage'];
  return typeof pkg === 'string' && pkg.length <= 255 && JAVA_PACKAGE.test(pkg) ? pkg : undefined;
}

/** The Node checks the same; nothing else reaches the device's shell. */
export const JAVA_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
