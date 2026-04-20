// Overview screen: fleet KPIs, sparklines, activity feed, alerts.

import type { ComponentType } from 'react';
import { useMemo } from 'react';

import {
  StatusBadge,
  StatusDot,
  Tag,
  Btn,
  Panel,
  LiveDot,
  Platform,
  EmptyState,
  Skeleton,
  IconChevRight,
  IconAlert,
  IconCheck,
  IconHeal,
  IconPlay,
  IconNodes,
  IconDevices,
  IconReserve,
  IconBolt,
} from '../primitives';
import type { IconProps } from '../primitives';
import { fetchDevices, fetchNodes, fetchSessions, fetchBuilds, useResource } from '../api';
import type {
  Alert,
  ActivityItem,
  DashboardBuild,
  DashboardNode,
  FleetState,
  Session,
} from '../types';
import { formatDur, relTime } from '../format';
import { useEventStream, DashboardEvents, type DashboardEnvelope } from '../realtime';

interface OverviewScreenProps {
  fleetState: FleetState;
  onNav?: (routeKey: string) => void;
}

export const OverviewScreen = ({ fleetState: _fleetState, onNav }: OverviewScreenProps) => {
  void _fleetState;

  const { data: devices, loading: devLoad } = useResource(fetchDevices);
  const { data: nodes, loading: nodeLoad } = useResource(fetchNodes);
  const { data: sessions, loading: sessLoad } = useResource(fetchSessions);
  const { data: builds, loading: buildLoad } = useResource(fetchBuilds);
  const initialLoading = devLoad || nodeLoad || sessLoad || buildLoad;

  const counts = {
    running: sessions.filter((s) => s.status === 'running').length,
    pending: sessions.filter((s) => s.status === 'pending').length,
    success: sessions.filter((s) => s.status === 'success').length,
    failed: sessions.filter((s) => s.status === 'failed').length,
  };
  const completed = counts.success + counts.failed;
  const passRate = completed > 0 ? +((counts.success / completed) * 100).toFixed(1) : 0;

  const kpis: KpiCardProps[] = [
    {
      label: 'Active sessions',
      value: counts.running,
      unit: '',
      color: 'var(--run)',
      deltaGood: true,
      sub: `${sessions.length} total in DB`,
    },
    {
      label: 'Queue depth',
      value: counts.pending,
      unit: '',
      color: 'var(--warn)',
      deltaGood: counts.pending === 0,
      sub: counts.pending > 0 ? 'Awaiting capacity' : 'queue clear',
    },
    {
      label: 'Pass rate',
      value: completed > 0 ? passRate : '—',
      unit: completed > 0 ? '%' : '',
      color: 'var(--ok)',
      deltaGood: passRate >= 90,
      sub: `${counts.success} / ${completed} sessions`,
    },
    {
      label: 'Healing rate',
      value: '—',
      unit: '',
      color: 'var(--heal)',
      deltaGood: true,
      sub: 'no heals captured yet',
    },
  ];

  const countBy = (pred: (d: (typeof devices)[number]) => boolean) => devices.filter(pred).length;
  const devicesByStatus = [
    { label: 'Free', count: countBy((d) => d.status === 'free'), color: 'var(--ok)' },
    { label: 'Busy', count: countBy((d) => d.status === 'busy'), color: 'var(--run)' },
    { label: 'Reserved', count: countBy((d) => d.status === 'reserved'), color: 'var(--heal)' },
    { label: 'Blocked', count: countBy((d) => d.status === 'blocked'), color: 'var(--fail)' },
    { label: 'Offline', count: countBy((d) => d.status === 'offline'), color: 'var(--off)' },
  ];
  const totalDevices = Math.max(
    1,
    devicesByStatus.reduce((s, d) => s + d.count, 0),
  );

  const byPlatform = (['android', 'ios'] as const).map((os) => {
    const own = devices.filter((d) => d.platform === os);
    const free = own.filter((d) => d.status === 'free').length;
    const busy = own.filter((d) => d.status === 'busy').length;
    return { os, free, busy, total: own.length };
  });

  const aliveNodes = nodes.filter((n) => n.status === 'healthy').length;
  const degradedNodes = nodes.filter((n) => n.status === 'degraded').length;
  const offlineNodes = nodes.filter((n) => n.status === 'offline').length;

  // Derive alerts from real state. No alerts = healthy banner.
  const alerts: Alert[] = useMemo(() => {
    const list: Alert[] = [];
    const now = Date.now();
    nodes.forEach((n) => {
      if (n.status === 'offline') {
        list.push({
          id: `node-offline-${n.id}`,
          level: 'error',
          title: `Node ${n.host} offline`,
          sub: `Heartbeat lost ${n.heartbeat_age}s ago · ${n.device_count} devices unavailable`,
          age: n.heartbeat_age * 1000,
        });
      } else if (n.status === 'degraded') {
        list.push({
          id: `node-degraded-${n.id}`,
          level: 'warn',
          title: `Node ${n.host} degraded`,
          sub: `Heartbeat slow (${n.heartbeat_age}s)`,
          age: n.heartbeat_age * 1000,
        });
      }
    });
    if (counts.pending > 0 && devices.every((d) => d.status !== 'free')) {
      list.push({
        id: 'queue-no-capacity',
        level: 'warn',
        title: 'Queue has pending sessions but no free devices',
        sub: `${counts.pending} waiting · check device capacity`,
        age: 0,
      });
    }
    if (nodes.length === 0) {
      list.push({
        id: 'no-nodes',
        level: 'warn',
        title: 'No nodes connected',
        sub: 'Hub cannot allocate devices until a Node registers',
        age: now,
      });
    }
    return list;
  }, [nodes, counts.pending, devices]);

  return (
    <div className="flex flex-1 min-h-0">
      <div className="flex-1 flex flex-col min-w-0">
        <main className="flex-1 p-6 space-y-5 overflow-y-auto">
          {/* KPI row */}
          <div className="grid grid-cols-4 gap-4">
            {kpis.map((k, i) => (
              <KpiCard key={k.label} {...k} loading={initialLoading} index={i} />
            ))}
          </div>

          <FleetDevicesPanel
            devices={devices}
            totalDevices={totalDevices}
            nodesCount={nodes.length}
            devicesByStatus={devicesByStatus}
            byPlatform={byPlatform}
          />

          <div className="grid grid-cols-2 gap-4">
            <SessionDurationPanel sessions={sessions} />
            <NodesListPanel
              nodes={nodes}
              alive={aliveNodes}
              degraded={degradedNodes}
              offline={offlineNodes}
            />
          </div>

          <RecentBuildsPanel builds={builds} onViewAll={() => onNav?.('builds')} />
        </main>
      </div>
      <HealthAndActivityRail alerts={alerts} />
    </div>
  );
};

// ====== KPI CARD ======
export interface KpiCardProps {
  label: string;
  value: number | string;
  unit: string;
  color: string;
  deltaGood: boolean;
  sub: string;
  loading?: boolean;
  index?: number;
}

export const KpiCard = ({ label, value, unit, sub, loading, index = 0 }: KpiCardProps) => {
  const isZero = value === 0 || value === '0';
  const isDash = value === '—';
  return (
    <div
      style={{
        animation: `kpi-enter 0.4s ${index * 0.08}s cubic-bezier(0.25, 0.46, 0.45, 0.94) both`,
      }}
      className="bg-card border border-border-subtle rounded-xl p-5 transition-all duration-300 hover:border-emerald-500/20 hover:shadow-[0_0_20px_rgba(16,185,129,0.04)] group min-h-[108px] flex flex-col"
    >
      <div className="text-[10px] font-medium tracking-[0.1em] uppercase text-text-muted mb-3">
        {label}
      </div>
      <div aria-live="polite" aria-atomic="true" className="flex items-center gap-2 min-h-[34px]">
        {loading ? (
          <Skeleton width={60} height={28} />
        ) : (
          <>
            <div className="text-3xl font-semibold text-text-primary leading-none tabnum">
              {value}
            </div>
            {unit && <div className="text-sm text-text-muted mt-1">{unit}</div>}
            {isZero && (
              <div className="w-1.5 h-1.5 rounded-full bg-emerald-400/60 animate-pulse-dot mt-1" />
            )}
          </>
        )}
      </div>
      {isDash && !loading && (
        <div className="flex items-center gap-1 mt-2.5 mb-1">
          <div className="h-[3px] w-5  rounded-full bg-elevated" />
          <div className="h-[3px] w-8  rounded-full bg-elevated" />
          <div className="h-[3px] w-4  rounded-full bg-elevated" />
          <div className="h-[3px] w-6  rounded-full bg-elevated" />
          <div className="h-[3px] w-3  rounded-full bg-elevated" />
        </div>
      )}
      {!isDash && <div className="h-[3px] mt-2.5 mb-1" />}
      <div className="text-xs text-text-muted mt-auto">
        {loading ? <Skeleton width={110} height={10} /> : sub}
      </div>
    </div>
  );
};

function sessionDurationSubtitle(sessions: Session[]): string {
  if (sessions.length === 0) return 'No sessions recorded yet';
  const durations = sessions.map((s) => s.duration_ms).sort((a, b) => a - b);
  const at = (pct: number) =>
    durations[Math.min(durations.length - 1, Math.floor(durations.length * pct))];
  const p50 = at(0.5);
  const p95 = at(0.95);
  return `${sessions.length} sessions · p50 ${formatDur(p50)} · p95 ${formatDur(p95)}`;
}

// ====== DURATION HISTOGRAM ======
const DURATION_BUCKETS: Array<{ label: string; max: number; status: 'ok' | 'warn' | 'fail' }> = [
  { label: '<30s', max: 30_000, status: 'ok' },
  { label: '30s-1m', max: 60_000, status: 'ok' },
  { label: '1-2m', max: 120_000, status: 'ok' },
  { label: '2-3m', max: 180_000, status: 'ok' },
  { label: '3-5m', max: 300_000, status: 'ok' },
  { label: '5-8m', max: 480_000, status: 'warn' },
  { label: '8-12m', max: 720_000, status: 'warn' },
  { label: '>12m', max: Infinity, status: 'fail' },
];

export const DurationHistogram = ({ sessions }: { sessions: Session[] }) => {
  const bins = useMemo(() => {
    const b = DURATION_BUCKETS.map((x) => ({ l: x.label, v: 0, status: x.status }));
    for (const s of sessions) {
      const idx = DURATION_BUCKETS.findIndex((x) => s.duration_ms < x.max);
      if (idx >= 0) b[idx].v += 1;
    }
    return b;
  }, [sessions]);

  if (sessions.length === 0) {
    return (
      <div style={{ height: 138, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <span style={{ fontSize: 11, color: 'var(--fg-3)' }}>No session history yet</span>
      </div>
    );
  }

  const max = Math.max(...bins.map((b) => b.v), 1);
  const colors: Record<'ok' | 'warn' | 'fail', string> = {
    ok: 'var(--run)',
    warn: 'var(--warn)',
    fail: 'var(--fail)',
  };
  return (
    <div style={{ height: 138, display: 'flex', alignItems: 'flex-end', gap: 4, paddingTop: 6 }}>
      {bins.map((b) => {
        const h = (b.v / max) * 100;
        return (
          <div
            key={b.l}
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <span className="tabnum" style={{ fontSize: 10, color: 'var(--fg-3)' }}>
              {b.v}
            </span>
            <div
              style={{
                width: '100%',
                height: `${h}%`,
                background: `linear-gradient(180deg, ${colors[b.status]}, ${colors[b.status]}aa)`,
                borderRadius: '2px 2px 0 0',
                minHeight: 3,
                boxShadow: `inset 0 0 0 1px ${colors[b.status]}66`,
              }}
            />
            <span style={{ fontSize: 10, color: 'var(--fg-2)' }}>{b.l}</span>
          </div>
        );
      })}
    </div>
  );
};

// ====== NODE GRID ======
interface NodeHealthGridProps {
  nodes?: DashboardNode[];
}

export const NodeHealthGrid = ({ nodes = [] }: NodeHealthGridProps) => (
  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
    {nodes.length === 0 && (
      <div
        style={{
          gridColumn: '1 / -1',
          padding: 18,
          fontSize: 11,
          color: 'var(--fg-3)',
          textAlign: 'center',
        }}
      >
        No nodes connected
      </div>
    )}
    {nodes.map((n) => {
      const color =
        n.status === 'healthy'
          ? 'var(--ok)'
          : n.status === 'degraded'
            ? 'var(--warn)'
            : 'var(--fail)';
      return (
        <div
          key={n.id}
          title={n.host}
          style={{
            padding: 6,
            background: 'var(--bg-2-solid)',
            border: `1px solid ${color}33`,
            borderLeft: `2px solid ${color}`,
            borderRadius: 3,
          }}
        >
          <div
            style={{
              fontSize: 10,
              color: 'var(--fg-1)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {n.host.split('.')[0]}
          </div>
          <div className="tabnum" style={{ fontSize: 10, color: 'var(--fg-3)' }}>
            {n.status === 'offline'
              ? '—'
              : n.devices_busy != null
                ? `${n.devices_busy}/${n.device_count}`
                : `${n.device_count}`}
          </div>
        </div>
      );
    })}
  </div>
);

// ====== BUILD ROW ======
interface BuildRowProps {
  build: DashboardBuild;
  last: boolean;
}

export const BuildRow = ({ build, last }: BuildRowProps) => {
  const rate = build.pass_rate;
  const rateColor = rate >= 95 ? 'var(--ok)' : rate >= 85 ? 'var(--warn)' : 'var(--fail)';
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '120px 1fr 90px 140px 90px auto',
        alignItems: 'center',
        gap: 12,
        padding: '10px 14px',
        borderBottom: last ? 'none' : '1px solid var(--line-1)',
        fontSize: 12,
      }}
    >
      <StatusBadge
        status={
          build.status === 'running' ? 'running' : build.status === 'passed' ? 'passed' : 'failed'
        }
        size="sm"
      />
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            color: 'var(--fg-0)',
            fontSize: 12.5,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {build.name}
        </div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-3)' }}>
          {build.commit ?? '—'} · @{build.author ?? '—'} ·{' '}
          {build.started_at != null ? relTime(build.started_at) : '—'}
        </div>
      </div>
      <div className="tabnum" style={{ fontSize: 11.5 }}>
        <span style={{ color: 'var(--ok)' }}>{build.passed}</span>
        <span style={{ color: 'var(--fg-3)' }}>/</span>
        <span style={{ color: 'var(--fg-1)' }}>{build.total}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <div
          style={{
            flex: 1,
            height: 4,
            background: 'var(--bg-3)',
            borderRadius: 2,
            overflow: 'hidden',
            display: 'flex',
          }}
        >
          <div style={{ width: `${rate}%`, background: rateColor }} />
          <div style={{ width: `${100 - rate}%`, background: 'var(--fail)', opacity: 0.4 }} />
        </div>
        <span
          className="tabnum"
          style={{ fontSize: 11, color: rateColor, width: 40, textAlign: 'right' }}
        >
          {rate}%
        </span>
      </div>
      <span className="tabnum" style={{ fontSize: 11, color: 'var(--fg-2)' }}>
        {build.duration_ms != null ? formatDur(build.duration_ms) : '—'}
      </span>
      <button style={{ color: 'var(--fg-3)' }}>
        <IconChevRight size={13} />
      </button>
    </div>
  );
};

// ====== ALERT ROW ======
interface AlertRowProps {
  alert: Alert;
  last: boolean;
}

export const AlertRow = ({ alert, last }: AlertRowProps) => {
  const colors: Record<Alert['level'], string> = {
    error: 'var(--fail)',
    warn: 'var(--warn)',
    info: 'var(--run)',
  };
  const c = colors[alert.level];
  return (
    <div
      style={{
        padding: 10,
        borderBottom: last ? 'none' : '1px solid var(--line-1)',
        display: 'flex',
        gap: 10,
      }}
    >
      <div
        style={{
          width: 2,
          background: c,
          borderRadius: 2,
          flex: 'none',
        }}
      />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
          <span style={{ fontSize: 11.5, color: 'var(--fg-0)', fontWeight: 500 }}>
            {alert.title}
          </span>
          <span
            style={{ marginLeft: 'auto', fontSize: 10, color: 'var(--fg-3)' }}
            className="tabnum"
          >
            {relTime(Date.now() - alert.age * 1000)}
          </span>
        </div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-2)', marginTop: 2 }}>{alert.sub}</div>
      </div>
    </div>
  );
};

// ====== LIVE ACTIVITY PANEL ======
function eventToActivity(env: DashboardEnvelope): ActivityItem {
  const payload = (env.payload as Record<string, any>) ?? {};
  const now = Date.now();
  const ageSec = Math.max(0, Math.round((now - env.receivedAt) / 1000));
  switch (env.event) {
    case DashboardEvents.SESSION_STARTED:
      return {
        at: ageSec,
        kind: 'start',
        msg: `Session ${payload.id ?? '?'} started`,
        sub: `${payload.device_name ?? payload.deviceUdid ?? ''} · ${payload.build_name ?? ''}`,
        sess: payload.id,
      };
    case DashboardEvents.SESSION_STOPPED: {
      const failed = payload.status === 'failed';
      return {
        at: ageSec,
        kind: failed ? 'fail' : 'pass',
        msg: `Session ${payload.id ?? '?'} ${payload.status ?? 'stopped'}`,
        sub: payload.failure_reason ?? payload.failureReason ?? '',
      };
    }
    case DashboardEvents.HEALING_ATTEMPT:
    case DashboardEvents.HEALING_SUCCESS:
      return {
        at: ageSec,
        kind: 'heal',
        msg: `Healing tier ${payload.tier ?? '?'} ${env.event === DashboardEvents.HEALING_SUCCESS ? 'resolved' : 'attempted'}`,
        sub: payload.selector ?? payload.original_selector ?? '',
        sess: payload.session_id,
      };
    case DashboardEvents.NODE_CONNECTED:
      return {
        at: ageSec,
        kind: 'node',
        msg: `Node ${payload.host ?? payload.nodeId ?? ''} connected`,
        sub: `${payload.deviceCount ?? 0} devices`,
      };
    case DashboardEvents.NODE_DISCONNECTED:
      return {
        at: ageSec,
        kind: 'node',
        level: 'warn',
        msg: `Node ${payload.host ?? payload.nodeId ?? ''} disconnected`,
        sub: 'lost heartbeat',
      };
    case DashboardEvents.DEVICE_ADDED:
      return {
        at: ageSec,
        kind: 'device',
        msg: `Device ${payload.udid ?? ''} online`,
        sub: `${payload.platform ?? ''} · ${payload.host ?? ''}`,
      };
    case DashboardEvents.DEVICE_REMOVED:
      return {
        at: ageSec,
        kind: 'device',
        level: 'warn',
        msg: `Device ${payload.udid ?? ''} offline`,
        sub: payload.host ?? '',
      };
    case DashboardEvents.DEVICE_STATUS_CHANGED:
      return {
        at: ageSec,
        kind: 'device',
        msg: `Device ${payload.udid ?? ''} → ${payload.status ?? '?'}`,
        sub: payload.sessionId ?? '',
      };
    default:
      return { at: ageSec, kind: 'start', msg: String(env.event), sub: '' };
  }
}

export const LiveActivityPanel = () => {
  const { events, connected } = useEventStream(80);
  const items: ActivityItem[] = events.map(eventToActivity);
  return (
    <Panel
      title="Activity"
      subtitle={
        !connected
          ? 'Waiting for socket'
          : items.length > 0
            ? `${items.length} recent events`
            : 'Listening for events'
      }
      right={connected ? <LiveDot label="LIVE" /> : <Tag tone="muted">offline</Tag>}
      noPad
      style={{ flex: 1 }}
    >
      {items.length === 0 ? (
        <EmptyState
          compact
          icon={IconBolt}
          title="No recent activity"
          note={
            connected
              ? 'Events from sessions, devices, and nodes will appear here.'
              : 'Dashboard socket not connected.'
          }
        />
      ) : (
        <div className="scroll" style={{ maxHeight: 520, overflowY: 'auto' }}>
          {items.map((a, i) => (
            <ActivityRow key={i} a={a} />
          ))}
        </div>
      )}
    </Panel>
  );
};

// ====== ACTIVITY ROW ======
interface ActivityRowProps {
  a: ActivityItem;
}

export const ActivityRow = ({ a }: ActivityRowProps) => {
  const iconMap: Record<ActivityItem['kind'], [ComponentType<IconProps>, string]> = {
    fail: [IconAlert, 'var(--fail)'],
    pass: [IconCheck, 'var(--ok)'],
    heal: [IconHeal, 'var(--heal)'],
    start: [IconPlay, 'var(--run)'],
    node: [IconNodes, 'var(--warn)'],
    device: [IconDevices, 'var(--fg-1)'],
    reserve: [IconReserve, 'var(--heal)'],
  };
  const [Ic, color] = iconMap[a.kind] || [IconBolt, 'var(--fg-1)'];
  return (
    <div
      style={{
        padding: '8px 12px',
        borderBottom: '1px solid var(--line-1)',
        display: 'flex',
        gap: 10,
        animation: 'stream-in 0.2s ease',
      }}
    >
      <div
        style={{
          width: 22,
          height: 22,
          flex: 'none',
          borderRadius: 4,
          background: `${color}1a`,
          color,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Ic size={12} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 11.5, color: 'var(--fg-0)' }}>{a.msg}</div>
        <div style={{ fontSize: 10.5, color: 'var(--fg-3)', marginTop: 1 }}>{a.sub}</div>
      </div>
      <span className="tabnum" style={{ fontSize: 10, color: 'var(--fg-3)', flex: 'none' }}>
        {a.at < 60
          ? `${a.at}s`
          : a.at < 3600
            ? `${Math.floor(a.at / 60)}m`
            : `${Math.floor(a.at / 3600)}h`}
      </span>
    </div>
  );
};

interface SegSmallProps {
  options: readonly string[];
  value: string;
  onChange?: (value: string) => void;
}

export const SegSmall = ({ options, value, onChange }: SegSmallProps) => (
  <div
    style={{
      display: 'inline-flex',
      gap: 1,
      background: 'var(--bg-2-solid)',
      border: '1px solid var(--line-1)',
      borderRadius: 4,
      padding: 1,
    }}
  >
    {options.map((o) => (
      <button
        key={o}
        onClick={() => onChange?.(o)}
        style={{
          padding: '2px 8px',
          fontSize: 10.5,
          color: value === o ? 'var(--fg-0)' : 'var(--fg-3)',
          background: value === o ? 'var(--bg-3)' : 'transparent',
          borderRadius: 3,
        }}
      >
        {o}
      </button>
    ))}
  </div>
);

// ====== FLEET DEVICES PANEL (Magic Patterns reference) ======

interface FleetDevicesPanelProps {
  devices: any[];
  totalDevices: number;
  nodesCount: number;
  devicesByStatus: { label: string; count: number; color: string }[];
  byPlatform: { os: 'android' | 'ios'; free: number; busy: number; total: number }[];
}

const STATUS_DOT_CLASS: Record<string, string> = {
  Free: 'bg-emerald-400',
  Busy: 'bg-amber-400',
  Reserved: 'bg-blue-400',
  Blocked: 'bg-red-400',
  Offline: 'bg-gray-500',
};

const FleetDevicesPanel = ({
  devices,
  totalDevices,
  nodesCount,
  devicesByStatus,
  byPlatform,
}: FleetDevicesPanelProps) => (
  <div className="bg-card border border-border-subtle rounded-xl p-5">
    <div className="flex items-center justify-between mb-5">
      <div>
        <h2 className="text-sm font-semibold text-text-primary">Fleet · Devices</h2>
        <p className="text-xs text-text-muted mt-0.5">
          {devices.length} total across {nodesCount} {nodesCount === 1 ? 'node' : 'nodes'}
        </p>
      </div>
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/20">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse-dot" />
        <span className="text-[11px] font-medium text-emerald-400">Live</span>
      </span>
    </div>

    <div className="flex gap-0">
      {/* By status */}
      <div className="flex-1 pr-6">
        <div className="text-[10px] font-medium tracking-[0.1em] uppercase text-text-muted mb-3">
          By Status
        </div>
        {/* stacked bar */}
        <div className="h-1.5 rounded-full bg-elevated overflow-hidden mb-4 flex">
          {devicesByStatus
            .filter((d) => d.count > 0)
            .map((d) => (
              <div
                key={d.label}
                title={`${d.label}: ${d.count}`}
                className={STATUS_DOT_CLASS[d.label] ?? 'bg-text-muted'}
                style={{ flex: d.count }}
              />
            ))}
        </div>
        <div className="space-y-2.5">
          {devicesByStatus.map((d) => (
            <div key={d.label} className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <div
                  className={`w-2 h-2 rounded-full ${STATUS_DOT_CLASS[d.label] ?? 'bg-text-muted'}`}
                />
                <span className="text-text-secondary">{d.label}</span>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-text-primary font-medium tabnum">{d.count}</span>
                <span className="text-text-muted w-8 text-right tabnum">
                  {totalDevices > 0 ? Math.round((d.count / totalDevices) * 100) : 0}%
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="w-px bg-border-subtle mx-1" />

      {/* By platform */}
      <div className="flex-1 pl-6">
        <div className="bg-elevated/30 rounded-lg p-4 -m-1">
          <div className="text-[10px] font-medium tracking-[0.1em] uppercase text-text-muted mb-3">
            By Platform
          </div>
          <div className="space-y-4">
            {byPlatform.map((p) => {
              const barPct = p.total > 0 ? Math.round((p.free / p.total) * 100) : 0;
              return (
                <div key={p.os}>
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-2">
                      <div
                        className={`w-3 h-3 rounded ${p.total > 0 ? 'bg-emerald-400/20' : 'bg-amber-400/20'} flex items-center justify-center`}
                      >
                        <div
                          className={`w-1.5 h-1.5 rounded-sm ${p.total > 0 ? 'bg-emerald-400' : 'bg-amber-400'}`}
                        />
                      </div>
                      <span className="text-xs font-medium text-text-primary uppercase tracking-wide">
                        {p.os}
                      </span>
                    </div>
                    <span className="text-xs text-text-secondary tabnum">
                      <span className="text-emerald-400">{p.free}</span>
                      <span className="text-text-muted"> / </span>
                      <span className="text-amber-400">{p.busy}</span>
                      <span className="text-text-muted"> / </span>
                      <span className="text-text-primary">{p.total}</span>
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-base overflow-hidden">
                    {barPct > 0 && (
                      <div
                        className="h-full rounded-full bg-emerald-400"
                        style={{ width: `${barPct}%` }}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="flex items-center gap-4 mt-4">
            <div className="flex items-center gap-1.5">
              <div className="w-2.5 h-2.5 rounded-sm bg-emerald-400" />
              <span className="text-[10px] text-text-muted">Free</span>
            </div>
            <div className="flex items-center gap-1.5">
              <div className="w-2.5 h-2.5 rounded-sm bg-amber-400" />
              <span className="text-[10px] text-text-muted">Busy</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
);

// ====== SESSION DURATION (empty state variant) ======

const SessionDurationPanel = ({ sessions }: { sessions: Session[] }) => {
  const subtitle = sessionDurationSubtitle(sessions);
  return (
    <div className="bg-card border border-border-subtle rounded-xl p-5 flex flex-col">
      <div>
        <h2 className="text-sm font-semibold text-text-primary">Session Duration</h2>
        <p className="text-xs text-text-muted mt-0.5">{subtitle}</p>
      </div>
      {sessions.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center pt-6 pb-2">
          <div className="flex items-end gap-2.5 h-24 w-full max-w-[220px] mb-4">
            {[35, 60, 45, 80, 55, 70, 40].map((h, i) => (
              <div
                key={i}
                className="flex-1 rounded-t-sm bg-elevated border border-border-subtle"
                style={{ height: `${h}%` }}
              />
            ))}
          </div>
          <div className="flex gap-2.5 w-full max-w-[220px] mb-3">
            {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
              <span key={i} className="flex-1 text-center text-[9px] text-text-muted/40">
                {d}
              </span>
            ))}
          </div>
          <p className="text-xs text-text-muted mt-1">Charts will appear once sessions run</p>
        </div>
      ) : (
        <div className="mt-3">
          <DurationHistogram sessions={sessions} />
        </div>
      )}
    </div>
  );
};

// ====== NODES LIST PANEL ======

const NodesListPanel = ({
  nodes,
  alive,
  degraded,
  offline,
}: {
  nodes: DashboardNode[];
  alive: number;
  degraded: number;
  offline: number;
}) => (
  <div className="bg-card border border-border-subtle rounded-xl p-5 flex flex-col">
    <div>
      <h2 className="text-sm font-semibold text-text-primary">Nodes</h2>
      <p className="text-xs text-text-muted mt-0.5">
        <span className={alive > 0 ? 'text-emerald-400' : ''}>{alive} healthy</span>
        <span className="mx-1">·</span>
        <span>{degraded} degraded</span>
        <span className="mx-1">·</span>
        <span>{offline} offline</span>
      </p>
    </div>
    <div className="mt-4 space-y-2">
      {nodes.length === 0 ? (
        <div className="bg-elevated/30 border border-border-subtle rounded-lg p-4 text-center text-xs text-text-muted">
          No nodes connected. Set <code className="mono">XENON_HUB_URL</code> on a Node to register.
        </div>
      ) : (
        nodes.map((n) => (
          <div
            key={n.id}
            className="bg-elevated border border-border-subtle rounded-lg overflow-hidden hover:border-emerald-500/20 transition-colors"
          >
            <div
              className={`h-[3px] w-full ${n.status === 'healthy' ? 'bg-emerald-400/80' : n.status === 'degraded' ? 'bg-amber-400/80' : 'bg-red-400/80'}`}
            />
            <div className="px-4 py-3 flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`w-1 h-8 rounded-full ${n.status === 'healthy' ? 'bg-emerald-400' : n.status === 'degraded' ? 'bg-amber-400' : 'bg-red-400'}`}
                />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-text-primary truncate">{n.host}</div>
                  <div className="text-[11px] text-text-muted tabnum mt-0.5">
                    {n.device_count} devices · {n.heartbeat_age}s heartbeat
                  </div>
                </div>
              </div>
              <span
                className={`text-[10px] font-medium uppercase tracking-wide px-2 py-0.5 rounded-md ${
                  n.status === 'healthy'
                    ? 'bg-emerald-500/10 text-emerald-400'
                    : n.status === 'degraded'
                      ? 'bg-amber-500/10 text-amber-400'
                      : 'bg-red-500/10 text-red-400'
                }`}
              >
                {n.status}
              </span>
            </div>
          </div>
        ))
      )}
    </div>
  </div>
);

// ====== RECENT BUILDS PANEL ======

const RecentBuildsPanel = ({
  builds,
  onViewAll,
}: {
  builds: DashboardBuild[];
  onViewAll: () => void;
}) => (
  <div className="bg-card border border-border-subtle rounded-xl p-5">
    <div className="flex items-center justify-between mb-4">
      <h2 className="text-sm font-semibold text-text-primary">Recent Builds</h2>
      <button
        onClick={onViewAll}
        className="flex items-center gap-1 text-xs text-text-muted hover:text-text-secondary transition-colors"
      >
        View all
        <IconChevRight size={12} />
      </button>
    </div>
    {builds.length === 0 ? (
      <div className="flex flex-col items-center justify-center py-6">
        <div className="w-10 h-10 rounded-xl bg-elevated border border-border-subtle flex items-center justify-center mb-3">
          <IconBolt size={18} />
        </div>
        <p className="text-sm text-text-muted">No builds yet</p>
        <p className="text-xs text-text-muted/60 mt-1">Build artifacts will appear here</p>
      </div>
    ) : (
      <div className="-mx-5 mt-1 border-t border-border-subtle">
        {builds.slice(0, 5).map((b, i) => (
          <BuildRow key={b.id} build={b} last={i === Math.min(4, builds.length - 1)} />
        ))}
      </div>
    )}
  </div>
);

// ====== HEALTH + ACTIVITY RIGHT RAIL ======

const HealthAndActivityRail = ({ alerts }: { alerts: Alert[] }) => {
  const { events, connected } = useEventStream(80);
  const items: ActivityItem[] = events.map(eventToActivity);
  return (
    <aside className="w-[300px] border-l border-border-subtle bg-card/40 flex flex-col overflow-y-auto">
      <div className="p-5 border-b border-border-subtle">
        <div className="text-[10px] font-medium tracking-[0.1em] uppercase text-text-muted mb-1">
          Health Alerts
        </div>
        <p className="text-xs text-text-muted mb-4">
          {alerts.length === 0 ? 'All systems healthy' : `${alerts.length} active`}
        </p>
        {alerts.length === 0 ? (
          <div className="flex flex-col items-center py-3">
            <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center mb-3">
              <IconCheck size={22} style={{ color: 'var(--ok)' }} />
            </div>
            <p className="text-sm font-medium text-text-primary">All systems healthy</p>
            <p className="text-xs text-text-muted mt-1 text-center leading-relaxed">
              Hub, nodes, and the queue look normal.
            </p>
          </div>
        ) : (
          <div className="space-y-1 -mx-1">
            {alerts.map((a, i) => (
              <AlertRow key={a.id} alert={a} last={i === alerts.length - 1} />
            ))}
          </div>
        )}
      </div>

      <div className="p-5 flex-1 min-h-0 flex flex-col">
        <div className="flex items-center justify-between mb-1">
          <div className="text-[10px] font-medium tracking-[0.1em] uppercase text-text-muted">
            Activity
          </div>
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border ${
              connected
                ? 'bg-emerald-500/10 border-emerald-500/20'
                : 'bg-red-500/10 border-red-500/20'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${connected ? 'bg-emerald-400 animate-pulse-dot' : 'bg-red-400'}`}
            />
            <span
              className={`text-[10px] font-medium ${connected ? 'text-emerald-400' : 'text-red-400'}`}
            >
              {connected ? 'LIVE' : 'OFFLINE'}
            </span>
          </span>
        </div>
        <p className="text-xs text-text-muted mb-4">
          {items.length > 0 ? `${items.length} recent events` : 'Listening for events'}
        </p>
        <div className="flex-1 overflow-y-auto -mx-2">
          {items.length === 0 ? (
            <p className="text-[11px] text-text-muted/50 mt-6 text-center">No recent activity</p>
          ) : (
            items.map((a, i) => <ActivityRow key={i} a={a} />)
          )}
        </div>
      </div>
    </aside>
  );
};
