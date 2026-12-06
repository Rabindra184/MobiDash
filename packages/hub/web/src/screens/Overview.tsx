// Overview screen: fleet KPIs, device and node health, session durations, builds, alerts and
// the live activity feed. Presentation follows docs/spec/design-system.md: ink and grey chrome,
// state color only as a dot beside a word, still (no entrance or streaming animation).

import type { ComponentType } from 'react';
import { useEffect, useMemo, useState } from 'react';

import {
  STATE_COLOR,
  Status,
  StatusBadge,
  StatusDot,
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
  IconStop,
  IconNodes,
  IconDevices,
  IconReserve,
  IconBolt,
  fmtAge,
} from '../primitives';
import type { IconProps, StateTone } from '../primitives';
import {
  fetchBuilds,
  fetchDevices,
  fetchHealingSummary,
  fetchNodes,
  fetchRunSummary,
  fetchSessions,
  useLabHealth,
  usePolled,
  useResource,
} from '../api';
import type { Alert, ActivityItem, DashboardBuild, DashboardNode, Session } from '../types';
import { formatDur, relTime } from '../format';
import { stateLabel, type BookingState } from '../bookingModel';
import { sessionEndActivity } from '../manualSessionModel';
import { useEventStream, useRealtime, DashboardEvents, type DashboardEnvelope } from '../realtime';

interface OverviewScreenProps {
  onNav?: (routeKey: string) => void;
  /** Opens the sessions of one build; without it, build rows have no open control. */
  onOpenBuild?: (build: DashboardBuild) => void;
}

/** The period the Overview's session numbers cover, compared with the one before it. */
const WINDOW_DAYS = 30;
/** Sessions, builds and totals: read this often, and soon after a session starts or ends. */
const SLOW_POLL_MS = 30_000;
const EVENT_DEBOUNCE_MS = 2_000;
const RECENT_SESSIONS = 20;
const RECENT_BUILDS = 5;

const windowStart = () => new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString();

/** A KPI's number, or a dash while it is not known. */
const known = (state: string, value: number | string): number | string =>
  state === 'ready' ? value : '—';

/** Panel and rail section heading: subhead role, 16/24 600. */
const HEADING = 'm-0 text-[14px] leading-5 font-semibold tracking-[-0.14px] text-ink';
/** Sentence-case group label inside a panel: 12/16 500 muted. */
const GROUP_LABEL = 'text-xs leading-4 font-medium text-text-muted';

export const OverviewScreen = ({ onNav, onOpenBuild }: OverviewScreenProps) => {
  const { data: devices, loading: devLoad } = useResource(fetchDevices);
  const { data: nodes, loading: nodeLoad, error: nodeError } = useResource(fetchNodes);
  const {
    data: sessions,
    loading: sessLoad,
    refetch: refetchSessions,
  } = useResource(() => fetchSessions(RECENT_SESSIONS), { pollMs: SLOW_POLL_MS });
  const {
    data: builds,
    loading: buildLoad,
    refetch: refetchBuilds,
  } = useResource(() => fetchBuilds(RECENT_BUILDS), { pollMs: SLOW_POLL_MS });
  const summary = usePolled(() => fetchRunSummary({ since: windowStart() }), SLOW_POLL_MS);
  const heals = usePolled(() => fetchHealingSummary(WINDOW_DAYS), SLOW_POLL_MS);
  const { health, error: healthError } = useLabHealth();
  const queued = health ? health.queue.waiting : null;

  // A session starting or ending changes these at once; a burst of events reads them once.
  const { subscribe } = useRealtime();
  const refetchSummary = summary.refetch;
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = subscribe((env) => {
      if (
        env.event !== DashboardEvents.SESSION_STARTED &&
        env.event !== DashboardEvents.SESSION_STOPPED
      )
        return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        refetchSessions();
        refetchBuilds();
        refetchSummary();
      }, EVENT_DEBOUNCE_MS);
    });
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribe, refetchSessions, refetchBuilds, refetchSummary]);

  const s = summary.data;
  const counts = {
    running: s?.runningNow ?? 0,
    pending: queued ?? 0,
    success: s?.current.passed ?? 0,
    failed: s?.current.failed ?? 0,
  };
  const completed = counts.success + counts.failed;
  const passRate = completed > 0 ? +((counts.success / completed) * 100).toFixed(1) : 0;
  const prevCompleted = s?.previous ? s.previous.passed + s.previous.failed : 0;
  const prevRate =
    s?.previous && prevCompleted > 0 ? (s.previous.passed / prevCompleted) * 100 : null;
  const rateDelta = completed > 0 && prevRate !== null ? +(passRate - prevRate).toFixed(1) : null;
  const notAvailable = 'Not available';
  const healed = heals.data?.current;

  // Pass rate leads: it is the number a lab is judged by.
  const kpis: KpiCardProps[] = [
    {
      label: 'Pass rate',
      value: known(summary.state, completed > 0 ? passRate : '—'),
      unit: summary.state === 'ready' && completed > 0 ? '%' : '',
      color: STATE_COLOR.ok,
      deltaGood: passRate >= 90,
      loading: summary.state === 'loading',
      sub:
        summary.state !== 'ready'
          ? notAvailable
          : completed === 0
            ? `No finished sessions in ${WINDOW_DAYS} days`
            : `${counts.success} of ${completed} in ${WINDOW_DAYS} days` +
              (rateDelta === null
                ? ''
                : ` · ${rateDelta >= 0 ? '+' : '−'}${Math.abs(rateDelta)} pts on the ${WINDOW_DAYS} before`),
    },
    {
      label: 'Active sessions',
      value: known(summary.state, counts.running),
      unit: '',
      color: STATE_COLOR.busy,
      deltaGood: true,
      loading: summary.state === 'loading',
      sub:
        summary.state === 'ready'
          ? `${s?.current.total ?? 0} sessions in ${WINDOW_DAYS} days` +
            (s?.previous ? ` (${s.previous.total} the ${WINDOW_DAYS} before)` : '')
          : notAvailable,
    },
    {
      label: 'Queue depth',
      value: queued ?? '—',
      unit: '',
      color: STATE_COLOR.warn,
      deltaGood: counts.pending === 0,
      loading: !health && !healthError,
      sub:
        queued === null ? notAvailable : counts.pending > 0 ? 'Awaiting capacity' : 'Queue clear',
    },
    {
      label: 'Self-healed finds',
      value: known(heals.state, healed?.totalHeals ?? 0),
      unit: '',
      color: STATE_COLOR.held,
      deltaGood: true,
      loading: heals.state === 'loading',
      sub:
        heals.state !== 'ready'
          ? notAvailable
          : (healed?.totalHeals ?? 0) > 0
            ? `in ${healed?.sessionsTouched ?? 0} sessions, ${WINDOW_DAYS} days`
            : `None in ${WINDOW_DAYS} days`,
    },
  ];

  const countBy = (pred: (d: (typeof devices)[number]) => boolean) => devices.filter(pred).length;
  // Tones match StatusBadge: blocking puts a device in maintenance, a warning state.
  const statusCount = (label: string, status: string, tone: StateTone): DeviceStatusCount => ({
    label,
    count: countBy((d) => d.status === status),
    tone,
    color: STATE_COLOR[tone],
  });
  const devicesByStatus = [
    statusCount('Free', 'free', 'ok'),
    statusCount('Busy', 'busy', 'busy'),
    statusCount('Reserved', 'reserved', 'held'),
    statusCount('Blocked', 'blocked', 'warn'),
    statusCount('Offline', 'offline', 'off'),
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
          sub:
            n.heartbeat_age < 0
              ? `No heartbeat received · ${n.device_count} devices unavailable`
              : `Heartbeat lost ${fmtAge(n.heartbeat_age)} ago · ${n.device_count} devices unavailable`,
          age: Math.max(0, n.heartbeat_age) * 1000,
        });
      } else if (n.status === 'degraded') {
        list.push({
          id: `node-degraded-${n.id}`,
          level: 'warn',
          title: `Node ${n.host} degraded`,
          sub:
            n.heartbeat_age < 0
              ? 'Connected, no heartbeat yet'
              : `Heartbeat slow (${fmtAge(n.heartbeat_age)})`,
          age: Math.max(0, n.heartbeat_age) * 1000,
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
    // Only from a list the Hub gave: a failed read is not "no nodes".
    if (!nodeLoad && !nodeError && nodes.length === 0) {
      list.push({
        id: 'no-nodes',
        level: 'warn',
        title: 'No nodes connected',
        sub: 'Hub cannot allocate devices until a Node registers',
        age: now,
      });
    }
    return list;
  }, [nodes, nodeLoad, nodeError, counts.pending, devices]);

  const topAlert = alerts.find((x) => x.level === 'error') ?? alerts[0];
  const [tab, setTab] = useState<'all' | 'failed' | 'running'>('all');

  return (
    // From 1280px the health and activity rail sits beside the page, each scrolling on its own;
    // narrower, it follows the page in one scroll.
    <div className="flex flex-col xl:flex-row flex-1 min-h-0 overflow-y-auto xl:overflow-hidden">
      <div className="xl:flex-1 flex flex-col min-w-0">
        <div className="flex-1 p-4 md:p-6 space-y-4 xl:overflow-y-auto">
          <h1 className="m-0 text-[24px] leading-8 font-semibold tracking-[-0.96px] text-ink">
            Overview
          </h1>

          {topAlert && (
            <AlertBanner
              alert={topAlert}
              more={alerts.length - 1}
              onNodes={() => onNav?.('nodes')}
            />
          )}

          {/* Key numbers, one strip: pass rate is wider because it is the one with a target */}
          <div className="grid grid-cols-2 xl:grid-cols-[1.4fr_1fr_1fr_1fr] gap-px bg-line border border-line rounded-card overflow-hidden">
            {kpis.map((k, i) => (
              <KpiCard key={k.label} {...k} index={i} />
            ))}
          </div>

          <RecentSessionsPanel
            sessions={sessions}
            tab={tab}
            onTab={setTab}
            loading={sessLoad}
            onViewAll={() => onNav?.('sessions')}
          />

          <FleetDevicesPanel
            devices={devices}
            totalDevices={totalDevices}
            nodesCount={nodes.length}
            devicesByStatus={devicesByStatus}
            byPlatform={byPlatform}
          />

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <SessionDurationPanel sessions={sessions} />
            <NodesListPanel
              nodes={nodes}
              alive={aliveNodes}
              degraded={degradedNodes}
              offline={offlineNodes}
            />
          </div>

          <RecentBuildsPanel
            builds={builds}
            onViewAll={() => onNav?.('builds')}
            onOpenBuild={onOpenBuild}
          />
        </div>
      </div>
      <HealthAndActivityRail alerts={alerts} />
    </div>
  );
};

// ====== ALERT BANNER ======

/** The most serious alert, above the numbers; the rest are in the rail. State color, with words. */
const AlertBanner = ({
  alert,
  more,
  onNodes,
}: {
  alert: Alert;
  more: number;
  onNodes: () => void;
}) => {
  const tone = ALERT_TONE[alert.level];
  return (
    <div
      role="alert"
      className="flex items-start gap-3 rounded-card border px-4 py-3"
      style={{
        borderColor: `color-mix(in srgb, ${STATE_COLOR[tone]} 40%, var(--line))`,
        background: `color-mix(in srgb, ${STATE_COLOR[tone]} 7%, var(--surface-raised))`,
      }}
    >
      <span className="mt-1.5 flex-none">
        <StatusDot color={STATE_COLOR[tone]} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-sm leading-5 font-semibold text-ink">{alert.title}</div>
        <div className="text-sm leading-5 text-text-secondary">
          {alert.sub}
          {more > 0 && (
            <span className="text-text-muted"> · and {more} more in the health rail</span>
          )}
        </div>
      </div>
      <Btn variant="outline" size="sm" onClick={onNodes}>
        View nodes
      </Btn>
    </div>
  );
};

// ====== RECENT SESSIONS ======

const RecentSessionsPanel = ({
  sessions,
  tab,
  onTab,
  loading,
  onViewAll,
}: {
  sessions: Session[];
  tab: 'all' | 'failed' | 'running';
  onTab: (t: 'all' | 'failed' | 'running') => void;
  loading: boolean;
  onViewAll: () => void;
}) => {
  const recent = [...sessions].sort((a, b) => b.started_at - a.started_at);
  const failed = recent.filter((x) => x.status === 'failed');
  const running = recent.filter((x) => x.status === 'running');
  const rows = (tab === 'failed' ? failed : tab === 'running' ? running : recent).slice(0, 8);
  const tabs = [
    { id: 'all' as const, label: 'All', n: recent.length },
    { id: 'failed' as const, label: 'Failed', n: failed.length },
    { id: 'running' as const, label: 'Running', n: running.length },
  ];
  return (
    <Panel
      title="Recent sessions"
      // The tab counts are of these rows, not of all sessions (the numbers above are).
      subtitle={sessions.length > 0 ? `The newest ${sessions.length}` : undefined}
      noPad
      right={
        <div className="flex items-center gap-2">
          <div role="group" aria-label="Show" className="flex items-center gap-1">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={tab === t.id}
                onClick={() => onTab(t.id)}
                className={`h-7 px-2 rounded-control text-xs font-medium inline-flex items-center gap-1.5 transition-colors duration-150 ${
                  tab === t.id ? 'bg-inset text-ink' : 'text-text-muted hover:text-ink'
                }`}
              >
                {t.label}
                <span
                  className={`tabnum ${t.id === 'failed' && t.n > 0 ? 'text-state-error-text' : 'text-text-muted'}`}
                >
                  {t.n}
                </span>
              </button>
            ))}
          </div>
          <Btn
            variant="secondary"
            size="sm"
            onClick={onViewAll}
            iconRight={<IconChevRight size={16} />}
          >
            View all
          </Btn>
        </div>
      }
    >
      {loading && sessions.length === 0 ? (
        <div className="p-4 space-y-3">
          <Skeleton height={16} />
          <Skeleton height={16} />
          <Skeleton height={16} />
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          compact
          title={tab === 'all' ? 'No sessions yet' : `No ${tab} sessions`}
          note="Sessions appear here as soon as a test starts."
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Test</th>
                <th scope="col">Device</th>
                <th scope="col" className="num">
                  Duration
                </th>
                <th scope="col" className="num">
                  Started
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((x) => (
                <tr key={x.id}>
                  <td>
                    <StatusBadge status={x.status} size="sm" />
                  </td>
                  <td className="primary">
                    <div className="truncate max-w-[220px]" title={x.title}>
                      {x.title}
                    </div>
                    {x.status === 'failed' && x.failure_reason ? (
                      <div
                        className="text-xs leading-4 text-state-error-text font-normal truncate max-w-[220px]"
                        title={x.failure_reason}
                      >
                        {x.failure_reason}
                      </div>
                    ) : (
                      x.build_name && (
                        <div className="mono text-xs leading-4 text-text-muted font-normal truncate max-w-[220px]">
                          {x.build_name}
                        </div>
                      )
                    )}
                  </td>
                  <td className="whitespace-nowrap">{x.device_name}</td>
                  <td className="num">{x.status === 'running' ? '—' : formatDur(x.duration_ms)}</td>
                  <td className="num whitespace-nowrap">{relTime(x.started_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
};

// ====== KPI CARD ======
export interface KpiCardProps {
  label: string;
  value: number | string;
  unit: string;
  /** Unused: KPIs are plain numbers in ink. Kept for callers. */
  color: string;
  /** Unused, kept for callers. */
  deltaGood: boolean;
  sub: string;
  loading?: boolean;
  /** Unused since the entrance animation went; kept for callers. */
  index?: number;
}

/** A label, a plain number and a caption on a raised card. No color, no animation. */
export const KpiCard = ({ label, value, unit, sub, loading }: KpiCardProps) => (
  <div className="bg-raised p-4 min-h-[92px] flex flex-col">
    <div className="text-sm leading-5 font-medium text-text-secondary">{label}</div>
    <div aria-live="polite" aria-atomic="true" className="flex items-baseline gap-1 mt-2 min-h-8">
      {loading ? (
        <Skeleton width={60} height={28} />
      ) : (
        <>
          <span className="text-[24px] leading-8 font-semibold tracking-[-0.96px] text-ink tabnum">
            {value}
          </span>
          {unit && <span className="text-sm leading-5 text-text-muted">{unit}</span>}
        </>
      )}
    </div>
    <div className="text-xs leading-4 text-text-muted mt-auto pt-3">
      {loading ? <Skeleton width={110} height={10} /> : sub}
    </div>
  </div>
);

function sessionDurationSubtitle(sessions: Session[]): string {
  if (sessions.length === 0) return 'No sessions recorded yet';
  const durations = sessions.map((s) => s.duration_ms).sort((a, b) => a - b);
  const at = (pct: number) =>
    durations[Math.min(durations.length - 1, Math.floor(durations.length * pct))];
  const p50 = at(0.5);
  const p95 = at(0.95);
  return `Newest ${sessions.length} sessions · p50 ${formatDur(p50)} · p95 ${formatDur(p95)}`;
}

// ====== DURATION HISTOGRAM ======
// Buckets past five minutes are flagged slow (warn) and past twelve very slow (error); the
// legend under the chart names both, so color is never the only cue.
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

const BUCKET_COLOR: Record<'ok' | 'warn' | 'fail', string> = {
  ok: 'var(--chart-1)',
  warn: STATE_COLOR.warn,
  fail: STATE_COLOR.error,
};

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
      <div className="h-[138px] flex items-center justify-center">
        <span className="text-xs leading-4 text-text-muted">No session history yet</span>
      </div>
    );
  }

  const max = Math.max(...bins.map((b) => b.v), 1);
  return (
    <div>
      <div
        role="img"
        aria-label={bins.map((b) => `${b.l}: ${b.v}`).join(', ')}
        className="h-[138px] flex gap-1 pt-1.5"
      >
        {bins.map((b) => (
          <div key={b.l} className="flex-1 min-w-0 flex flex-col items-center gap-1">
            <span className="text-xs leading-4 text-text-muted tabnum">{b.v}</span>
            {/* Bars stand on a shared zero baseline; an empty bucket draws no bar. */}
            <div className="w-full flex-1 flex items-end border-b border-line-strong">
              <div
                className="w-full rounded-t-[2px]"
                style={{ height: `${(b.v / max) * 100}%`, background: BUCKET_COLOR[b.status] }}
              />
            </div>
            <span className="text-xs leading-4 text-text-secondary whitespace-nowrap">{b.l}</span>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-4 mt-3">
        <Status tone="warn" size="sm">
          Slow, 5–12 min
        </Status>
        <Status tone="error" size="sm">
          Very slow, over 12 min
        </Status>
      </div>
    </div>
  );
};

// ====== NODE GRID ======
interface NodeHealthGridProps {
  nodes?: DashboardNode[];
}

export const NodeHealthGrid = ({ nodes = [] }: NodeHealthGridProps) => (
  <div className="grid grid-cols-4 gap-2">
    {nodes.length === 0 && (
      <div className="col-span-full p-4 text-xs leading-4 text-text-muted text-center">
        No nodes connected
      </div>
    )}
    {nodes.map((n) => (
      <div
        key={n.id}
        title={n.host}
        className="bg-raised border border-line rounded-control px-2 py-1.5 min-w-0"
      >
        <div className="mono text-xs leading-4 text-ink truncate">{n.host.split('.')[0]}</div>
        <div className="flex items-center justify-between gap-2 mt-1">
          <StatusBadge status={n.status} size="sm" />
          <span className="text-xs leading-4 text-text-muted tabnum">
            {n.status === 'offline'
              ? '—'
              : n.devices_busy != null
                ? `${n.devices_busy}/${n.device_count}`
                : `${n.device_count}`}
          </span>
        </div>
      </div>
    ))}
  </div>
);

// ====== BUILD ROW ======
interface BuildRowProps {
  build: DashboardBuild;
  last: boolean;
  /** Opens the build's sessions. Without it the row has no open control. */
  onOpen?: () => void;
}

/**
 * One build as a grid row. On a phone it keeps the status, the name, the pass rate and the open
 * control; the count, the bar and the duration come back from 768px.
 */
export const BuildRow = ({ build, last, onOpen }: BuildRowProps) => {
  const rate = build.pass_rate;
  // A build with only test results has no sessions: no rate to show, an empty bar.
  const noSessions = build.total === 0;
  return (
    // The row click is a mouse shortcut; the chevron button is the keyboard control.
    <div
      onClick={onOpen}
      className={`grid grid-cols-[96px_minmax(0,1fr)_auto_auto] md:grid-cols-[120px_minmax(0,1fr)_90px_140px_90px_auto] items-center gap-3 px-4 py-[var(--row-py)] text-sm hover:bg-inset ${
        last ? '' : 'border-b border-line'
      } ${onOpen ? 'cursor-pointer' : ''}`}
    >
      {build.status === 'running' || build.status === 'passed' || build.status === 'failed' ? (
        <StatusBadge status={build.status} size="sm" />
      ) : (
        // Sessions with no verdict, as the Builds page says it.
        <StatusBadge status="other" size="sm">
          No verdict
        </StatusBadge>
      )}
      <div className="min-w-0">
        <div className="text-sm leading-5 text-ink truncate">{build.name}</div>
        <div className="text-xs leading-4 text-text-muted truncate">
          <span className="mono">{build.commit ?? '—'}</span> · @{build.author ?? '—'} ·{' '}
          {build.started_at != null ? relTime(build.started_at) : '—'}
        </div>
      </div>
      <div className="hidden md:block text-sm text-text-secondary tabnum">
        <span className="text-ink">{build.passed}</span>
        <span className="text-text-muted">/</span>
        {build.total}
      </div>
      {/* Pass rate: passed share in ok, failed share in error, with the number beside it. */}
      <div className="flex items-center gap-2">
        <div
          aria-hidden="true"
          className="hidden md:flex flex-1 h-1 rounded-sm bg-inset overflow-hidden"
        >
          {noSessions ? null : (
            <>
              <div style={{ width: `${rate}%`, background: STATE_COLOR.ok }} />
              <div style={{ width: `${100 - rate}%`, background: STATE_COLOR.error }} />
            </>
          )}
        </div>
        <span className="text-xs leading-4 text-text-secondary tabnum w-10 text-right">
          {noSessions ? '—' : `${rate}%`}
        </span>
      </div>
      <span className="hidden md:inline text-xs leading-4 text-text-secondary tabnum">
        {build.duration_ms != null ? formatDur(build.duration_ms) : '—'}
      </span>
      {onOpen ? (
        <button
          type="button"
          aria-label={`Open sessions of build ${build.name}`}
          title="Open this build's sessions"
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          className="inline-flex items-center justify-center w-6 h-6 rounded-control text-text-muted hover:text-ink"
        >
          <IconChevRight size={16} />
        </button>
      ) : (
        // Keeps the last grid column as wide as it is with the chevron.
        <span aria-hidden="true" className="w-6 h-6" />
      )}
    </div>
  );
};

// ====== ALERT ROW ======
interface AlertRowProps {
  alert: Alert;
  last: boolean;
}

const ALERT_TONE: Record<Alert['level'], StateTone> = {
  error: 'error',
  warn: 'warn',
  info: 'busy',
};

export const AlertRow = ({ alert, last }: AlertRowProps) => (
  <div className={`py-2.5 flex gap-2.5 ${last ? '' : 'border-b border-line'}`}>
    {/* The dot sits beside the alert's own title, which names the problem. */}
    <span className="flex items-center h-5 flex-none">
      <StatusDot color={STATE_COLOR[ALERT_TONE[alert.level]]} />
    </span>
    <div className="flex-1 min-w-0">
      <div className="flex gap-2 items-baseline">
        <span className="text-sm leading-5 font-medium text-ink">{alert.title}</span>
        <span className="ml-auto text-xs leading-4 text-text-muted tabnum flex-none">
          {relTime(Date.now() - alert.age * 1000)}
        </span>
      </div>
      <div className="text-xs leading-4 text-text-secondary mt-0.5">{alert.sub}</div>
    </div>
  </div>
);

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
    case DashboardEvents.SESSION_STOPPED:
      // A manual session (take control) only ends: never passed or failed.
      return {
        at: ageSec,
        ...sessionEndActivity({
          ...payload,
          failure_reason: payload.failure_reason ?? payload.failureReason ?? '',
        }),
      };
    case DashboardEvents.NODE_CONNECTED:
      return {
        at: ageSec,
        kind: 'node',
        msg: `Node ${payload.name ?? payload.host ?? payload.nodeId ?? ''} connected`,
        // The stream's node.online carries no device count.
        sub: 'online',
      };
    case DashboardEvents.NODE_DISCONNECTED:
      return {
        at: ageSec,
        kind: 'node',
        level: 'warn',
        msg: `Node ${payload.name ?? payload.host ?? payload.nodeId ?? ''} disconnected`,
        sub: 'offline or no heartbeat for 2 min',
      };
    case DashboardEvents.SESSION_HEALED: {
      // The row truncates the locators; the score is a word, never a color.
      const score =
        typeof payload.confidence === 'number' ? ` · ${Math.round(payload.confidence * 100)}%` : '';
      return {
        at: ageSec,
        kind: 'heal',
        msg: `Session ${payload.id ?? '?'} healed a find`,
        sub: `${payload.strategy ?? ''} ${payload.selector ?? ''} → ${payload.healedStrategy ?? ''} ${payload.healedSelector ?? ''}${score}`,
        sess: payload.id,
      };
    }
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
    case DashboardEvents.BOOKING_CHANGED: {
      const state = String(payload.state ?? '');
      const words = stateLabel(state as BookingState, payload.reason ?? null);
      return {
        at: ageSec,
        kind: 'reserve',
        level: state === 'missed' ? 'error' : state === 'delayed' ? 'warn' : undefined,
        msg: `Booking of ${payload.deviceName ?? payload.udid ?? 'a device'}: ${words.toLowerCase()}`,
        sub: payload.bookedBy ?? '',
      };
    }
    default:
      return { at: ageSec, kind: 'start', msg: String(env.event), sub: '' };
  }
}

/** Live events state as dot + word: the still Live marker, or Offline. */
const LiveState = ({ connected }: { connected: boolean }) =>
  connected ? (
    <LiveDot />
  ) : (
    <Status tone="off" size="sm">
      Offline
    </Status>
  );

export const LiveActivityPanel = () => {
  const { events, connected } = useEventStream(80);
  const items: ActivityItem[] = events.map(eventToActivity);
  return (
    <Panel
      title="Activity"
      subtitle={
        !connected
          ? 'Waiting for the Hub'
          : items.length > 0
            ? `${items.length} recent events`
            : 'Listening for events'
      }
      right={<LiveState connected={connected} />}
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
              ? 'Events from sessions, devices, nodes, and heals will appear here.'
              : 'Not connected to the Hub’s live events.'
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

const ACTIVITY_ICON: Record<ActivityItem['kind'], ComponentType<IconProps>> = {
  fail: IconAlert,
  pass: IconCheck,
  heal: IconHeal,
  start: IconPlay,
  end: IconStop,
  node: IconNodes,
  device: IconDevices,
  reserve: IconReserve,
};

/** One event: a 16px icon in the text color, the message, and its age. Still, no slide-in. */
export const ActivityRow = ({ a }: ActivityRowProps) => {
  const Ic = ACTIVITY_ICON[a.kind] || IconBolt;
  return (
    <div className="px-3 py-2 border-b border-line flex gap-2.5">
      <span className="flex items-center h-5 flex-none text-text-muted">
        <Ic size={16} />
      </span>
      <div className="flex-1 min-w-0">
        <div className="text-sm leading-5 text-ink">{a.msg}</div>
        {a.sub && <div className="text-xs leading-4 text-text-muted mt-0.5 truncate">{a.sub}</div>}
      </div>
      <span className="text-xs leading-5 text-text-muted tabnum flex-none">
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
  <div className="inline-flex gap-px p-px bg-raised border border-line rounded-control">
    {options.map((o) => (
      <button
        key={o}
        type="button"
        aria-pressed={value === o}
        onClick={() => onChange?.(o)}
        className={`h-6 px-2 text-xs rounded-[4px] transition-colors duration-150 ease-out ${
          value === o ? 'bg-inset text-ink' : 'text-text-muted hover:text-ink'
        }`}
      >
        {o}
      </button>
    ))}
  </div>
);

// ====== FLEET DEVICES PANEL ======

interface DeviceStatusCount {
  label: string;
  count: number;
  tone: StateTone;
  color: string;
}

interface FleetDevicesPanelProps {
  devices: any[];
  totalDevices: number;
  nodesCount: number;
  devicesByStatus: DeviceStatusCount[];
  byPlatform: { os: 'android' | 'ios'; free: number; busy: number; total: number }[];
}

const FleetDevicesPanel = ({
  devices,
  totalDevices,
  nodesCount,
  devicesByStatus,
  byPlatform,
}: FleetDevicesPanelProps) => (
  <Panel
    title="Devices"
    subtitle={`${devices.length} total across ${nodesCount} ${nodesCount === 1 ? 'node' : 'nodes'}`}
    right={<LiveDot />}
  >
    {/* Side by side from 768px; stacked, with a rule between, on phones. */}
    <div className="flex flex-col md:flex-row gap-5 md:gap-0">
      {/* By status */}
      <div className="flex-1 md:pr-6">
        <div className={`${GROUP_LABEL} mb-3`}>By status</div>
        <div aria-hidden="true" className="h-1.5 rounded-sm bg-inset overflow-hidden mb-4 flex">
          {devicesByStatus
            .filter((d) => d.count > 0)
            .map((d) => (
              <div
                key={d.label}
                title={`${d.label}: ${d.count}`}
                style={{ flex: d.count, background: d.color }}
              />
            ))}
        </div>
        <div className="space-y-2">
          {devicesByStatus.map((d) => (
            <div key={d.label} className="flex items-center justify-between">
              <Status tone={d.tone} size="sm">
                {d.label}
              </Status>
              <div className="flex items-center gap-3 text-xs leading-4">
                <span className="text-ink font-medium tabnum">{d.count}</span>
                <span className="text-text-muted w-8 text-right tabnum">
                  {totalDevices > 0 ? Math.round((d.count / totalDevices) * 100) : 0}%
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="h-px md:h-auto md:w-px bg-line" />

      {/* By platform */}
      <div className="flex-1 md:pl-6">
        <div className={`${GROUP_LABEL} mb-3`}>By platform</div>
        <div className="space-y-4">
          {byPlatform.map((p) => {
            const freePct = p.total > 0 ? (p.free / p.total) * 100 : 0;
            const busyPct = p.total > 0 ? (p.busy / p.total) * 100 : 0;
            return (
              <div key={p.os}>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="inline-flex items-center gap-2 text-sm leading-5 font-medium text-ink">
                    <Platform os={p.os} size={14} />
                    {p.os === 'android' ? 'Android' : 'iOS'}
                  </span>
                  <span className="text-xs leading-4 text-text-muted tabnum">
                    <span className="text-ink">{p.free}</span> free ·{' '}
                    <span className="text-ink">{p.busy}</span> busy ·{' '}
                    <span className="text-ink">{p.total}</span> total
                  </span>
                </div>
                <div aria-hidden="true" className="h-1.5 rounded-sm bg-inset overflow-hidden flex">
                  <div style={{ width: `${freePct}%`, background: STATE_COLOR.ok }} />
                  <div style={{ width: `${busyPct}%`, background: STATE_COLOR.busy }} />
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-4 mt-4">
          <Status tone="ok" size="sm">
            Free
          </Status>
          <Status tone="busy" size="sm">
            Busy
          </Status>
        </div>
      </div>
    </div>
  </Panel>
);

// ====== SESSION DURATION ======

const SessionDurationPanel = ({ sessions }: { sessions: Session[] }) => {
  const subtitle = sessionDurationSubtitle(sessions);
  return (
    <Panel title="Session duration" subtitle={subtitle}>
      {sessions.length === 0 ? (
        <EmptyState
          compact
          title="No sessions yet"
          note="The duration chart appears once sessions run."
        />
      ) : (
        <>
          <DurationHistogram sessions={sessions} />
          <p className="m-0 mt-3 text-xs leading-4 text-text-muted">
            Sessions counted by how long they ran. Does not show whether they passed.
          </p>
        </>
      )}
    </Panel>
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
  <Panel
    title="Nodes"
    subtitle={
      <span className="tabnum">
        {alive} healthy · {degraded} degraded · {offline} offline
      </span>
    }
    noPad
  >
    {nodes.length === 0 ? (
      <div className="m-5 p-4 bg-inset rounded-control text-center text-sm leading-5 text-text-secondary">
        No nodes connected. Set <code className="mono">XENON_HUB_URL</code> on a Node to register.
      </div>
    ) : (
      <table className="ds-table">
        <thead>
          <tr>
            <th scope="col">Host</th>
            <th scope="col" className="num">
              Devices
            </th>
            <th scope="col" className="num">
              Heartbeat
            </th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => (
            <tr key={n.id}>
              <td className="primary">
                <span className="mono">{n.host}</span>
              </td>
              <td className="num">{n.device_count}</td>
              <td className="num">{fmtAge(n.heartbeat_age)}</td>
              <td>
                <StatusBadge status={n.status} size="sm" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    )}
  </Panel>
);

// ====== RECENT BUILDS PANEL ======

const RecentBuildsPanel = ({
  builds,
  onViewAll,
  onOpenBuild,
}: {
  builds: DashboardBuild[];
  onViewAll: () => void;
  onOpenBuild?: (build: DashboardBuild) => void;
}) => (
  <Panel
    title="Recent builds"
    right={
      <Btn
        type="button"
        variant="secondary"
        size="sm"
        onClick={onViewAll}
        iconRight={<IconChevRight size={16} />}
      >
        View all
      </Btn>
    }
    noPad
  >
    {builds.length === 0 ? (
      <EmptyState
        compact
        icon={IconBolt}
        title="No builds yet"
        note="A session joins a build when it sets the xenon:build capability."
      />
    ) : (
      builds
        .slice(0, 5)
        .map((b, i) => (
          <BuildRow
            key={b.id}
            build={b}
            last={i === Math.min(4, builds.length - 1)}
            onOpen={onOpenBuild && (() => onOpenBuild(b))}
          />
        ))
    )}
  </Panel>
);

// ====== HEALTH + ACTIVITY RIGHT RAIL ======

const HealthAndActivityRail = ({ alerts }: { alerts: Alert[] }) => {
  const { events, connected } = useEventStream(80);
  const items: ActivityItem[] = events.map(eventToActivity);
  return (
    <aside className="xl:w-[300px] flex-none border-t xl:border-t-0 xl:border-l border-line bg-raised flex flex-col xl:overflow-y-auto">
      <section className="p-4 border-b border-line">
        <h2 className={HEADING}>Health alerts</h2>
        <p className="m-0 mt-0.5 mb-4 text-xs leading-4 text-text-muted">
          {alerts.length === 0 ? 'All systems healthy' : `${alerts.length} active`}
        </p>
        {alerts.length === 0 ? (
          <div className="py-1">
            <Status tone="ok">All systems healthy</Status>
            <p className="m-0 mt-1 text-xs leading-4 text-text-muted">
              Hub, nodes, and the queue look normal.
            </p>
          </div>
        ) : (
          <div>
            {alerts.map((a, i) => (
              <AlertRow key={a.id} alert={a} last={i === alerts.length - 1} />
            ))}
          </div>
        )}
      </section>

      <section className="p-4 flex-1 min-h-0 flex flex-col">
        <div className="flex items-center justify-between">
          <h2 className={HEADING}>Activity</h2>
          <LiveState connected={connected} />
        </div>
        <p className="m-0 mt-0.5 mb-4 text-xs leading-4 text-text-muted">
          {items.length > 0 ? `${items.length} recent events` : 'Listening for events'}
        </p>
        <div className="flex-1 overflow-y-auto -mx-3 max-h-[480px] xl:max-h-none">
          {items.length === 0 ? (
            <p className="m-0 mt-6 text-xs leading-4 text-text-muted text-center">
              No recent activity
            </p>
          ) : (
            items.map((a, i) => <ActivityRow key={i} a={a} />)
          )}
        </div>
      </section>
    </aside>
  );
};
