/**
 * What the people running a lab read (docs/adr/0033): its health now, how its devices spent their
 * time, and Prometheus metrics. Every read is one organisation's, straight from Postgres, so any
 * Hub answers the same.
 */
import { deviceHealthWarnings, nodeIsUp, nodeStatus } from '../node-gateway/health';
import type { RunHistory } from '../session/RunHistory';
import { STATUS_BUCKETS } from '../session/RunHistory';
import {
  emptyShares,
  ratiosOf,
  splitTime,
  SHARES,
  type Shares,
  type StateChange,
} from './utilisation';

/** A device in cleanup this long is shown as needing attention. */
const CLEANUP_STUCK_MS = 10 * 60_000;
const METRICS_CACHE_MS = 5_000;
import { summarise } from '../stream/StreamHealth';
import type { StreamHealthSnapshot } from '../stream/StreamHealth';

const DAY_MS = 86_400_000;

// Defined beside the gateway, which also disconnects the devices of a Node that stopped heartbeating.
export { NODE_STALE_MS, nodeIsUp } from '../node-gateway/health';

export interface Attention {
  kind:
    | 'node_offline'
    | 'node_degraded'
    | 'device_quarantined'
    | 'device_maintenance'
    | 'device_offline'
    | 'cleanup_stuck'
    | 'device_health';
  subjectType: 'node' | 'device';
  id: string;
  name: string;
  since: string | null;
  detail: string | null;
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const sqlList = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(', ');

export class LabService {
  private readonly metricsCache = new Map<string, { at: number; text: string }>();

  constructor(
    private readonly db: any,
    private readonly runs: Pick<RunHistory, 'summary'>,
    /**
     * This Hub's stream health (STR-012), read when asked; null while the relay is off (no v1
     * Node path). Per Hub and reset at restart, unlike the rest of Lab, which reads Postgres.
     */
    private readonly streams: () => StreamHealthSnapshot | null = () => null,
    /** What this Hub has seen of its proxy (HTTPS enforcement); null when not behind one. */
    private readonly proxy: () => {
      expectsForwardedProto: boolean;
      forwardedProtoSeen: boolean;
      warning: string | null;
    } | null = () => null,
  ) {}

  /** One organisation's share of the stream snapshot: its own devices only. */
  private streamsOf(
    devices: { id: string; udid: string; name: string | null; platform: string | null }[],
  ) {
    const snapshot = this.streams();
    if (!snapshot) return { available: false as const, since: null, open: [], lastHour: null };
    const byId = new Map(devices.map((d) => [d.id, d]));
    const name = (id: string) => byId.get(id)?.name || byId.get(id)?.udid || id;
    const lastHour = summarise(snapshot.events, new Set(byId.keys()));
    return {
      available: true as const,
      since: new Date(snapshot.since).toISOString(),
      open: snapshot.open
        .filter((o) => byId.has(o.deviceId))
        .map((o) => ({
          deviceId: o.deviceId,
          name: name(o.deviceId),
          udid: o.udid,
          platform: byId.get(o.deviceId)?.platform ?? null,
          viewers: o.viewers,
          requestedAt: new Date(o.requestedAt).toISOString(),
          startupMs: o.startupMs,
          fps: o.fps,
          kbps: o.kbps,
          lastFrameAt: o.lastFrameAt === null ? null : new Date(o.lastFrameAt).toISOString(),
        })),
      lastHour: {
        ...lastHour,
        failingDevices: lastHour.failingDevices.map((f) => ({
          ...f,
          name: name(f.deviceId),
          lastAt: new Date(f.lastAt).toISOString(),
        })),
      },
    };
  }

  private async nodes(orgId: string) {
    const rows = await this.db.node.findMany({
      // A revoked Node is no longer part of the lab (ADR-0063).
      where: { organizationId: orgId, revokedAt: null },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        status: true,
        lastHeartbeatAt: true,
        hostHealth: true,
        healthReportedAt: true,
      },
    });
    const now = Date.now();
    return rows.map((n: any) => {
      const up = nodeIsUp(n, now);
      const { status, reasons } = nodeStatus({
        connected: up,
        hostHealth: n.hostHealth,
        healthReportedAt: n.healthReportedAt,
        now,
      });
      return { ...n, up, status, degradedReasons: reasons };
    });
  }

  /** Requests waiting for a device, sessions and SDK leases alike, a group once. */
  async queue(orgId: string): Promise<{ waiting: number; oldestQueuedAt: Date | null }> {
    const [row]: any[] = await this.db.$queryRawUnsafe(
      `SELECT count(DISTINCT coalesce(group_id, id))::int AS waiting, min(queued_at) AS oldest
         FROM session_requests
        WHERE organization_id = $1 AND state IN ('QUEUED', 'DISPATCHING') AND deadline_at > now()`,
      orgId,
    );
    return { waiting: row.waiting, oldestQueuedAt: row.oldest ?? null };
  }

  /** Each device with its states, Node and the time its lifecycle last changed. */
  private async devices(orgId: string): Promise<any[]> {
    return this.db.$queryRawUnsafe(
      `SELECT d.id, d.udid, d.name, d.platform, d.node_id AS "nodeId",
              d.lifecycle_state AS lifecycle, d.connection_state AS connection,
              d.connection_changed_at AS "connectionChangedAt", d.health,
              (SELECT max(e.occurred_at) FROM device_events e
                WHERE e.device_id = d.id AND e.kind = 'lifecycle') AS "lifecycleChangedAt"
         FROM "Device" d WHERE d.organization_id = $1
        ORDER BY d.name, d.udid`,
      orgId,
    );
  }

  async health(orgId: string, openAlerts: unknown[] = []) {
    const now = Date.now();
    const since = new Date(now - DAY_MS);
    const [nodes, devices, queue, summary, [events]] = await Promise.all([
      this.nodes(orgId),
      this.devices(orgId),
      this.queue(orgId),
      this.runs.summary(orgId, { since }),
      this.db.$queryRawUnsafe(
        `SELECT count(*) FILTER (WHERE kind = 'lifecycle' AND to_state = 'QUARANTINED')::int AS quarantines,
                count(*) FILTER (WHERE cause = 'cleanup.failed')::int AS "cleanupFailures"
           FROM device_events WHERE organization_id = $1 AND occurred_at > $2`,
        orgId,
        since,
      ) as Promise<any[]>,
    ]);
    const up = new Map<string, boolean>(nodes.map((n: any) => [n.id, n.up]));
    const attention: Attention[] = [];
    for (const n of nodes) {
      if (!n.up) {
        attention.push({
          kind: 'node_offline',
          subjectType: 'node',
          id: n.id,
          name: n.name,
          since: iso(n.lastHeartbeatAt),
          detail: null,
        });
      } else if (n.status === 'degraded') {
        attention.push({
          kind: 'node_degraded',
          subjectType: 'node',
          id: n.id,
          name: n.name,
          since: null,
          detail: n.degradedReasons.join(', '),
        });
      }
    }
    for (const d of devices) {
      const base = { subjectType: 'device' as const, id: d.id, name: d.name || d.udid };
      if (d.lifecycle === 'QUARANTINED') {
        attention.push({
          ...base,
          kind: 'device_quarantined',
          since: iso(d.lifecycleChangedAt),
          detail: null,
        });
      } else if (d.lifecycle === 'MAINTENANCE') {
        attention.push({
          ...base,
          kind: 'device_maintenance',
          since: iso(d.lifecycleChangedAt),
          detail: null,
        });
      } else if (d.connection !== 'CONNECTED' && d.nodeId && up.get(d.nodeId)) {
        // A device on a dead Node is that Node's problem, listed once above.
        attention.push({
          ...base,
          kind: 'device_offline',
          since: iso(d.connectionChangedAt),
          detail: d.connection,
        });
      } else if (
        d.lifecycle === 'CLEANUP' &&
        d.lifecycleChangedAt &&
        now - new Date(d.lifecycleChangedAt).getTime() > CLEANUP_STUCK_MS
      ) {
        attention.push({
          ...base,
          kind: 'cleanup_stuck',
          since: iso(d.lifecycleChangedAt),
          detail: null,
        });
      } else {
        const warnings = deviceHealthWarnings(d.health);
        if (warnings.length) {
          attention.push({
            ...base,
            kind: 'device_health',
            since: null,
            detail: warnings.join(', '),
          });
        }
      }
    }
    const count = (key: string) => {
      const out: Record<string, number> = {};
      for (const d of devices) out[d[key]] = (out[d[key]] ?? 0) + 1;
      return out;
    };
    const c = summary.current;
    const decided = c.passed + c.failed;
    return {
      generatedAt: new Date(now).toISOString(),
      nodes: nodes.map((n: any) => ({
        id: n.id,
        name: n.name,
        status: n.status,
        degradedReasons: n.degradedReasons,
        lastHeartbeatAt: iso(n.lastHeartbeatAt),
        devices: devices.filter((d) => d.nodeId === n.id).length,
      })),
      devices: {
        total: devices.length,
        byLifecycle: count('lifecycle'),
        byConnection: count('connection'),
      },
      attention,
      queue: {
        waiting: queue.waiting,
        oldestQueuedAt: iso(queue.oldestQueuedAt),
        oldestWaitMs: queue.oldestQueuedAt ? now - queue.oldestQueuedAt.getTime() : null,
      },
      last24h: {
        sessions: c.total,
        passed: c.passed,
        failed: c.failed,
        running: summary.runningNow,
        failureRate: decided ? Math.round((c.failed / decided) * 10_000) / 10_000 : null,
        quarantines: events.quarantines,
        cleanupFailures: events.cleanupFailures,
      },
      alerts: openAlerts,
      streams: this.streamsOf(devices),
      proxy: this.proxy(),
    };
  }

  /** Every device's (or Node's) time over the last `days`, split into shares, with its sessions. */
  async utilisation(orgId: string, options: { days?: unknown; by?: unknown }) {
    const days = Math.min(90, Math.max(1, Math.trunc(Number(options.days)) || 7));
    const by = options.by === 'node' ? 'node' : 'device';
    const to = new Date();
    const from = new Date(to.getTime() - days * DAY_MS);
    const [devices, initial, changes, sessions, nodes]: any[][] = await Promise.all([
      this.db.$queryRawUnsafe(
        `SELECT id, udid, name, platform, node_id AS "nodeId" FROM "Device"
          WHERE organization_id = $1 ORDER BY name, udid`,
        orgId,
      ),
      // The states in force at the window's start: each device's last change before it.
      this.db.$queryRawUnsafe(
        `SELECT DISTINCT ON (device_id, kind) device_id AS "deviceId", kind, to_state AS "to"
           FROM device_events WHERE organization_id = $1 AND occurred_at < $2
          ORDER BY device_id, kind, occurred_at DESC, id DESC`,
        orgId,
        from,
      ),
      this.db.$queryRawUnsafe(
        `SELECT device_id AS "deviceId", kind, to_state AS "to", occurred_at AS "at"
           FROM device_events WHERE organization_id = $1 AND occurred_at >= $2
          ORDER BY occurred_at, id`,
        orgId,
        from,
      ),
      // A session's device is the one its lease was on, never its udid alone. Test runs only: a
      // manual session (take control) is no result, though its hold is in the time shares.
      this.db.$queryRawUnsafe(
        `SELECT l.device_id AS "deviceId", count(*)::int AS total,
                count(*) FILTER (WHERE s.status IN (${sqlList(STATUS_BUCKETS.passed)}))::int AS passed,
                count(*) FILTER (WHERE s.status IN (${sqlList(STATUS_BUCKETS.failed)}))::int AS failed
           FROM "Session" s
           JOIN session_requests r ON r.id = s.id AND r.organization_id = s.organization_id
           JOIN device_leases l ON l.id = r.lease_id
          WHERE s.organization_id = $1 AND s."startTime" >= $2 AND s.origin = 'test'
          GROUP BY l.device_id`,
        orgId,
        from,
      ),
      this.db.node.findMany({ where: { organizationId: orgId }, select: { id: true, name: true } }),
    ]);
    const start = new Map<string, { lifecycle: string | null; connection: string | null }>();
    for (const r of initial) {
      const s = start.get(r.deviceId) ?? { lifecycle: null, connection: null };
      s[r.kind === 'lifecycle' ? 'lifecycle' : 'connection'] = r.to;
      start.set(r.deviceId, s);
    }
    const byDevice = new Map<string, StateChange[]>();
    for (const c of changes) {
      const list = byDevice.get(c.deviceId) ?? [];
      list.push({ at: new Date(c.at), kind: c.kind, to: c.to });
      byDevice.set(c.deviceId, list);
    }
    const runs = new Map<string, any>(sessions.map((s) => [s.deviceId, s]));
    const rows = devices.map((d) => {
      const { shares, knownMs } = splitTime(
        from,
        to,
        start.get(d.id) ?? { lifecycle: null, connection: null },
        byDevice.get(d.id) ?? [],
      );
      const r = runs.get(d.id) ?? { total: 0, passed: 0, failed: 0 };
      return { device: d, shares, knownMs, sessions: r };
    });
    const report = (
      shares: Shares,
      knownMs: number,
      r: { total: number; passed: number; failed: number },
    ) => {
      const decided = r.passed + r.failed;
      return {
        knownMs,
        shares,
        ...ratiosOf(shares, knownMs),
        sessions: r.total,
        passed: r.passed,
        failed: r.failed,
        failureRate: decided ? Math.round((r.failed / decided) * 10_000) / 10_000 : null,
      };
    };
    if (by === 'device') {
      return {
        by,
        days,
        from: from.toISOString(),
        to: to.toISOString(),
        items: rows.map((r) => ({
          id: r.device.id,
          udid: r.device.udid,
          name: r.device.name,
          platform: r.device.platform,
          nodeId: r.device.nodeId,
          ...report(r.shares, r.knownMs, r.sessions),
        })),
      };
    }
    const names = new Map<string, string>(nodes.map((n: any) => [n.id, n.name]));
    const groups = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = r.device.nodeId ?? '';
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return {
      by,
      days,
      from: from.toISOString(),
      to: to.toISOString(),
      items: [...groups.entries()].map(([nodeId, members]) => {
        const shares = emptyShares();
        let knownMs = 0;
        const s = { total: 0, passed: 0, failed: 0 };
        for (const m of members) {
          for (const k of SHARES) shares[k] += m.shares[k];
          knownMs += m.knownMs;
          s.total += m.sessions.total;
          s.passed += m.sessions.passed;
          s.failed += m.sessions.failed;
        }
        return {
          id: nodeId || null,
          name: names.get(nodeId) ?? null,
          devices: members.length,
          ...report(shares, knownMs, s),
        };
      }),
    };
  }

  /** Prometheus text exposition 0.0.4 for one organisation, cached a few seconds. */
  async metrics(orgId: string, openAlerts: { kind: string }[]): Promise<string> {
    const cached = this.metricsCache.get(orgId);
    if (cached && Date.now() - cached.at < METRICS_CACHE_MS) return cached.text;
    const since = new Date(Date.now() - DAY_MS);
    const [devices, nodes, queue, running, sessions, [events], [heals]]: any[] = await Promise.all([
      this.db.$queryRawUnsafe(
        `SELECT lifecycle_state AS state, connection_state AS connection,
                lower(coalesce(platform, 'unknown')) AS platform, count(*)::int AS n
           FROM "Device" WHERE organization_id = $1 GROUP BY 1, 2, 3`,
        orgId,
      ),
      this.nodes(orgId),
      this.queue(orgId),
      // Test runs only, as the session summary counts them: manual sessions are not runs.
      this.db.session.count({
        where: { organizationId: orgId, status: 'running', origin: 'test' },
      }),
      this.db.$queryRawUnsafe(
        `SELECT status, count(*)::int AS n FROM "Session"
          WHERE organization_id = $1 AND "startTime" > $2 AND origin = 'test' GROUP BY status`,
        orgId,
        since,
      ),
      this.db.$queryRawUnsafe(
        `SELECT count(*) FILTER (WHERE kind = 'lifecycle' AND to_state = 'QUARANTINED')::int AS quarantines,
                count(*) FILTER (WHERE cause = 'cleanup.failed')::int AS cleanups
           FROM device_events WHERE organization_id = $1 AND occurred_at > $2`,
        orgId,
        since,
      ),
      this.db.$queryRawUnsafe(
        `SELECT count(*)::int AS n FROM healing_events WHERE organization_id = $1 AND created_at > $2`,
        orgId,
        since,
      ),
    ]);
    const out: string[] = [];
    const metric = (name: string, help: string, samples: [Record<string, string>, number][]) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      for (const [labels, value] of samples) {
        const l = Object.entries(labels)
          .map(
            ([k, v]) =>
              `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`,
          )
          .join(',');
        out.push(`${name}${l ? `{${l}}` : ''} ${value}`);
      }
    };
    metric(
      'xenon_devices',
      'Devices by lifecycle state, connection state and platform.',
      devices.map((d: any) => [
        { state: d.state, connection: d.connection, platform: d.platform },
        d.n,
      ]),
    );
    const nodeCounts: Record<string, number> = { online: 0, degraded: 0, offline: 0 };
    for (const n of nodes) nodeCounts[n.status] += 1;
    metric(
      'xenon_nodes',
      'Nodes by status.',
      Object.entries(nodeCounts).map(([status, n]) => [{ status }, n]),
    );
    metric('xenon_queue_waiting', 'Requests waiting for a device, a group once.', [
      [{}, queue.waiting],
    ]);
    metric('xenon_queue_oldest_wait_seconds', 'How long the oldest waiting request has waited.', [
      [
        {},
        queue.oldestQueuedAt ? Math.round((Date.now() - queue.oldestQueuedAt.getTime()) / 1000) : 0,
      ],
    ]);
    metric('xenon_sessions_running', 'Sessions running now.', [[{}, running]]);
    const results: Record<string, number> = { passed: 0, failed: 0, other: 0 };
    for (const s of sessions) {
      const bucket = (STATUS_BUCKETS.passed as readonly string[]).includes(s.status)
        ? 'passed'
        : (STATUS_BUCKETS.failed as readonly string[]).includes(s.status)
          ? 'failed'
          : s.status === 'running'
            ? null
            : 'other';
      if (bucket) results[bucket] += s.n;
    }
    metric(
      'xenon_sessions_last_24h',
      'Sessions started in the last 24 hours that have ended, by result.',
      Object.entries(results).map(([result, n]) => [{ result }, n]),
    );
    metric('xenon_quarantines_last_24h', 'Devices quarantined in the last 24 hours.', [
      [{}, events.quarantines],
    ]);
    metric('xenon_cleanup_failures_last_24h', 'Cleanups that failed in the last 24 hours.', [
      [{}, events.cleanups],
    ]);
    metric('xenon_heals_last_24h', 'Finds answered by self-healing in the last 24 hours.', [
      [{}, heals.n],
    ]);
    const alerts: Record<string, number> = { node_offline: 0, device_offline: 0, queue_stalled: 0 };
    for (const a of openAlerts) alerts[a.kind] = (alerts[a.kind] ?? 0) + 1;
    metric(
      'xenon_alerts_open',
      'Open lab alerts by kind.',
      Object.entries(alerts).map(([kind, n]) => [{ kind }, n]),
    );
    // Stream health (STR-012): this Hub's own streams, so a scrape of each Hub gives its share.
    const snapshot = this.streams();
    if (snapshot) {
      const ids = new Set<string>(
        (
          await this.db.$queryRawUnsafe(`SELECT id FROM "Device" WHERE organization_id = $1`, orgId)
        ).map((d: any) => d.id),
      );
      const open = snapshot.open.filter((o) => ids.has(o.deviceId));
      const hour = summarise(snapshot.events, ids);
      metric('xenon_streams_open', 'Device screen streams open on this Hub.', [[{}, open.length]]);
      metric('xenon_stream_viewers', 'People watching device screens on this Hub.', [
        [{}, open.reduce((n, o) => n + o.viewers, 0)],
      ]);
      metric(
        'xenon_stream_starts_last_hour',
        'Screen streams asked of a Node in the last hour on this Hub, by outcome.',
        [
          [{ outcome: 'started' }, hour.starts],
          [{ outcome: 'node_refused' }, hour.failedByCause.node_refused],
          [{ outcome: 'open_timeout' }, hour.failedByCause.open_timeout],
        ],
      );
      metric(
        'xenon_streams_dropped_last_hour',
        'Screen streams that stopped while someone watched, in the last hour on this Hub.',
        [[{}, hour.dropped]],
      );
      metric(
        'xenon_stream_slow_viewers_last_hour',
        'Viewers cut off for falling behind, in the last hour on this Hub.',
        [[{}, hour.slowViewers]],
      );
    }
    const text = `${out.join('\n')}\n`;
    this.metricsCache.set(orgId, { at: Date.now(), text });
    return text;
  }
}
