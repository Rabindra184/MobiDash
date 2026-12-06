// CPU and memory across sessions (PERF-012, docs/adr/0035): one app on one kind of phone, per day
// or per build, from the rolled-up sessions. A chart with its insight as the title, a caption of
// what it leaves out, and the same figures as a table.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Btn, IconChevDown, IconChevUp, LoadError, Panel, Skeleton } from '../primitives';
import { fetchPerformanceTrends, type RunFilter } from '../api';
import type { PerfMetric, PerformanceTrends } from '../types';
import { FilterPill } from './Sessions';
import { chooseTrendApp, defaultTrendApp, trendAppKey } from '../perfTrendModel';
import { sectionStyle } from './Account';

const METRICS: { key: PerfMetric; label: string; unit: '%' | 'MB'; app: boolean }[] = [
  { key: 'appCpu', label: 'App CPU', unit: '%', app: true },
  { key: 'appMemMb', label: 'App memory', unit: 'MB', app: true },
  { key: 'deviceCpu', label: 'Device CPU', unit: '%', app: false },
  { key: 'deviceMemMb', label: 'Device memory', unit: 'MB', app: false },
];

const fmt = (v: number | null, unit: '%' | 'MB') =>
  v === null ? '—' : unit === '%' ? `${v.toFixed(1)}%` : `${Math.round(v)} MB`;

// Whether a collapsible trend is open, per browser and per page that folds it: the page's own
// list comes first.
const OPEN_KEY = 'xenon.sessions.trendOpen';
const readOpen = (key: string) => {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
};

// The chart takes its panel's width (never narrower than MIN_W) and a fixed height.
const MIN_W = 240;
const H = 164;
const PAD = { top: 12, right: 44, bottom: 26, left: 44 };

function label(key: string, by: 'day' | 'build') {
  return by === 'day'
    ? new Date(`${key}T00:00:00Z`).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        timeZone: 'UTC',
      })
    : key;
}

/** On the axis, a build's end: build names of one pipeline differ in their last characters. */
const axisLabel = (key: string, by: 'day' | 'build') => {
  const l = label(key, by);
  return l.length > 12 ? `…${l.slice(-11)}` : l;
};

/** The width of an element, followed as it resizes (the chart is drawn in real pixels). */
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Two lines on one zero-based scale: the average, and the sessions' 95th percentile. */
function Chart({
  data,
  metric,
  highlight,
  width,
}: {
  data: PerformanceTrends;
  metric: (typeof METRICS)[number];
  highlight?: string;
  width: number;
}) {
  const W = Math.max(MIN_W, width);
  const points = data.points;
  const avg = points.map((p) => p.series[metric.key].avg);
  const p95 = points.map((p) => p.series[metric.key].p95);
  const top = Math.max(1, ...avg.map((v) => v ?? 0), ...p95.map((v) => v ?? 0));
  const max = metric.unit === '%' ? Math.min(100, top * 1.15) : top * 1.15;
  const x = (i: number) =>
    PAD.left + (points.length <= 1 ? 0.5 : i / (points.length - 1)) * (W - PAD.left - PAD.right);
  const y = (v: number) => PAD.top + (1 - v / max) * (H - PAD.top - PAD.bottom);
  const path = (values: (number | null)[]) =>
    values
      .map((v, i) => (v === null ? null : `${x(i).toFixed(1)},${y(v).toFixed(1)}`))
      .filter(Boolean)
      .join(' ');
  const last = (values: (number | null)[]) => {
    for (let i = values.length - 1; i >= 0; i--) if (values[i] !== null) return i;
    return -1;
  };
  // Labels at most every ~90px, the first, the last and the build being looked at; never two
  // closer than that.
  const every = Math.max(1, Math.ceil(points.length / 6));
  const labelled: number[] = [];
  points.forEach((p, i) => {
    const wanted = i % every === 0 || i === points.length - 1 || p.key === highlight;
    if (!wanted) return;
    const prev = labelled.at(-1);
    if (prev !== undefined && x(i) - x(prev) < 90) {
      // The build being looked at, or the last, wins over the one before it.
      if (p.key === highlight || (i === points.length - 1 && points[prev]!.key !== highlight)) {
        labelled.pop();
      } else return;
    }
    labelled.push(i);
  });
  const lines = [
    { name: 'avg', values: avg, color: 'var(--chart-1)' },
    { name: 'p95', values: p95, color: 'var(--chart-2)' },
  ];
  // Each line is named at its last point. Where the two ends meet, the names are pushed apart,
  // the higher line's name above the lower one's, so they never print over each other.
  const ends = lines.map((l) => {
    const i = last(l.values);
    return i < 0 ? null : { x: x(i) + 6, y: y(l.values[i]!) + 4 };
  });
  const [a, b] = ends;
  if (a && b && Math.abs(a.y - b.y) < 14) {
    const mid = (a.y + b.y) / 2;
    const [upper, lower] = a.y <= b.y ? [a, b] : [b, a];
    upper.y = mid - 7;
    lower.y = mid + 7;
  }
  // A name never drops into the axis labels' row: the lowest sits on the plot's bottom edge and
  // the other keeps its 14px above it.
  const floor = H - PAD.bottom;
  const named = ends.filter((e): e is { x: number; y: number } => e !== null);
  const sink = Math.max(0, ...named.map((e) => e.y - floor));
  named.forEach((e) => (e.y -= sink));
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      width={W}
      height={H}
      role="img"
      aria-label={`${metric.label}, average and 95th percentile per ${data.by}`}
      style={{ display: 'block' }}
    >
      {[0, max / 2, max].map((v) => (
        <g key={v}>
          <line
            x1={PAD.left}
            x2={W - PAD.right}
            y1={y(v)}
            y2={y(v)}
            stroke="var(--line)"
            strokeWidth={1}
          />
          <text
            x={PAD.left - 6}
            y={y(v) + 4}
            textAnchor="end"
            fontSize={12}
            fill="var(--text-muted)"
            className="tabnum"
          >
            {fmt(v, metric.unit)}
          </text>
        </g>
      ))}
      {highlight &&
        points.map((p, i) =>
          p.key === highlight ? (
            <line
              key="hl"
              x1={x(i)}
              x2={x(i)}
              y1={PAD.top}
              y2={H - PAD.bottom}
              stroke="var(--line-strong)"
              strokeDasharray="3 3"
            />
          ) : null,
        )}
      {lines.map((l, li) => (
        <g key={l.name}>
          <polyline
            points={path(l.values)}
            fill="none"
            stroke={l.color}
            strokeWidth={2}
            strokeLinejoin="round"
          />
          {l.values.map((v, i) =>
            v === null ? null : <circle key={i} cx={x(i)} cy={y(v)} r={2.5} fill={l.color} />,
          )}
          {ends[li] && (
            <text x={ends[li]!.x} y={ends[li]!.y} fontSize={12} fill="var(--text-secondary)">
              {l.name}
            </text>
          )}
        </g>
      ))}
      {labelled.map((i) => (
        <text
          key={points[i]!.key}
          x={x(i)}
          y={H - 6}
          textAnchor="middle"
          fontSize={12}
          fill={points[i]!.key === highlight ? 'var(--text-primary)' : 'var(--text-muted)'}
        >
          {axisLabel(points[i]!.key, data.by)}
        </text>
      ))}
    </svg>
  );
}

/** The chart at its frame's width, drawn once that width is known. */
function SizedChart(props: Omit<Parameters<typeof Chart>[0], 'width'>) {
  const [ref, width] = useWidth<HTMLDivElement>();
  return (
    <div ref={ref} style={{ overflowX: 'auto', minHeight: H }}>
      {width > 0 && <Chart {...props} width={width} />}
    </div>
  );
}

export function PerformanceTrend({
  filter,
  by,
  highlight,
  collapsible,
  openKey = OPEN_KEY,
}: {
  /** Where a collapsible trend remembers being open; the Sessions page's by default. */
  openKey?: string;
  filter: RunFilter;
  by: 'day' | 'build';
  /** A build to mark on the chart (the one being looked at). */
  highlight?: string;
  /**
   * Shown as one line with its headline until opened, so the page's own list stays near the
   * top; the choice is remembered in this browser.
   */
  collapsible?: boolean;
}) {
  const [open, setOpenState] = useState(() => !collapsible || readOpen(openKey));
  const setOpen = (v: boolean) => {
    setOpenState(v);
    try {
      localStorage.setItem(openKey, v ? '1' : '0');
    } catch {
      // Private mode: the choice lasts for this page only.
    }
  };
  const [app, setApp] = useState('');
  const [metricKey, setMetricKey] = useState<PerfMetric>('appCpu');
  const [data, setData] = useState<PerformanceTrends | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const filterKey = JSON.stringify(filter);
  const [appId, platform] = app ? (JSON.parse(app) as [string, string | null]) : [null, null];
  // On a build's page, the app that build ran: the chart shows it unless another is chosen.
  // Undefined while it is being looked up, '' when there is none.
  const [preferred, setPreferred] = useState<string | undefined>(highlight ? undefined : '');

  useEffect(() => {
    if (!highlight) {
      setPreferred('');
      return;
    }
    let live = true;
    setPreferred(undefined);
    fetchPerformanceTrends({ build: highlight }, { by: 'build' })
      .then((d) => {
        if (!live) return;
        const top = defaultTrendApp(d.apps);
        setPreferred(top ? trendAppKey(top) : '');
      })
      .catch(() => live && setPreferred(''));
    return () => {
      live = false;
    };
  }, [highlight]);

  useEffect(() => {
    if (preferred === undefined) return;
    let live = true;
    setError(null);
    fetchPerformanceTrends(JSON.parse(filterKey), {
      by,
      ...(appId ? { app: appId } : {}),
      ...(platform ? { platform } : {}),
    })
      .then((d) => {
        if (!live) return;
        setData(d);
        // A trend is read for one app on one kind of phone: the build's own, else the
        // commonest that is not the home screen, unless one is chosen and still among what this
        // filter has figures for.
        const next = chooseTrendApp(app, preferred, d.apps);
        if (next !== app) setApp(next);
      })
      .catch((e) => live && setError(e));
    return () => {
      live = false;
    };
    // `app` is read through `appId` and `platform`; `preferred` only once, before a choice.
  }, [filterKey, by, appId, platform, preferred]);

  const metric = METRICS.find((m) => m.key === metricKey)!;
  const options = useMemo(
    () =>
      (data?.apps ?? []).map(
        (a) =>
          [
            JSON.stringify([a.appId, a.platform]),
            `${a.appId}${a.platform ? ` (${a.platform === 'ios' ? 'iOS' : 'Android'})` : ''}`,
          ] as [string, string],
      ),
    [data],
  );
  const points = data?.points ?? [];
  const has = points.some((p) => p.series[metric.key].avg !== null);
  const overLimit = points.reduce((n, p) => n + p.overLimit, 0);
  const sessions = points.reduce((n, p) => n + p.sessions, 0);
  // The insight: where the newest point stands against the first.
  const withValue = points.filter((p) => p.series[metric.key].avg !== null);
  const first = withValue[0]?.series[metric.key].avg ?? null;
  const latest = withValue.at(-1)?.series[metric.key].avg ?? null;
  const title =
    first === null || latest === null || withValue.length < 2
      ? `${metric.label} per ${by}`
      : latest === first
        ? `${metric.label} is unchanged across ${withValue.length} ${by === 'day' ? 'days' : 'builds'}`
        : `${metric.label} ${latest > first ? 'rose' : 'fell'} from ${fmt(first, metric.unit)} to ${fmt(latest, metric.unit)} on average`;

  if (!open) {
    const headline = error
      ? 'Could not read CPU and memory figures'
      : !data
        ? 'Reading CPU and memory figures…'
        : !has
          ? 'No session in this range has CPU and memory figures yet'
          : `${title} · ${sessions.toLocaleString()} sessions${overLimit ? `, ${overLimit} over their limits` : ''}`;
    return (
      <section className="rounded-card border border-line bg-raised" style={sectionStyle}>
        <div className="flex flex-wrap items-center gap-3 px-4 py-2.5">
          <div className="min-w-[min(100%,12rem)] flex-1">
            <h2 className="m-0 text-[14px] font-semibold leading-5 tracking-[-0.14px] text-ink">
              Performance trend
            </h2>
            <div className="mt-0.5 text-xs leading-4 text-text-muted">{headline}</div>
          </div>
          <Btn
            size="sm"
            icon={<IconChevDown size={14} />}
            aria-expanded={false}
            onClick={() => setOpen(true)}
          >
            Show chart
          </Btn>
        </div>
      </section>
    );
  }

  return (
    <Panel
      title="Performance trend"
      subtitle={
        data
          ? `${sessions.toLocaleString()} sessions with CPU and memory figures${overLimit ? `, ${overLimit} over their limits` : ''}${
              by === 'day' && !filter.since
                ? ', last 30 days'
                : by === 'build'
                  ? ', latest 30 builds'
                  : ''
            }`
          : undefined
      }
      right={
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, minWidth: 0, maxWidth: '100%' }}>
          {options.length > 0 && (
            <FilterPill label="app" value={app} setValue={setApp} options={options} />
          )}
          <FilterPill
            label="figure"
            value={metricKey}
            setValue={(v) => setMetricKey(v as PerfMetric)}
            options={METRICS.map((m) => [m.key, m.label] as [string, string])}
          />
          {collapsible && (
            <Btn
              size="sm"
              icon={<IconChevUp size={14} />}
              aria-expanded
              onClick={() => setOpen(false)}
            >
              Hide chart
            </Btn>
          )}
        </div>
      }
      style={sectionStyle}
    >
      {error && <LoadError error={error} />}
      {!data && !error && <Skeleton height={140} />}
      {data && !has && (
        <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
          {points.length === 0
            ? 'No session in this range has CPU and memory figures yet. They are kept for Appium sessions on Nodes that sample them.'
            : `No session here has ${metric.label.toLowerCase()} figures. iPhones report app figures only when the session names its app (appium:bundleId).`}
        </p>
      )}
      {data && has && (
        <figure style={{ margin: 0 }}>
          <figcaption style={{ fontSize: 14, fontWeight: 500, margin: '0 0 8px' }}>
            {title}
          </figcaption>
          <SizedChart data={data} metric={metric} highlight={highlight} />
          <p
            style={{
              margin: '8px 0 0',
              maxWidth: '75ch',
              color: 'var(--text-muted)',
              fontSize: 12,
            }}
          >
            avg is every sample of every session; p95 is the mean of each session's 95th percentile.
            Peaks are in the table. CPU is a share of the whole device; sessions without this figure
            are left out.
          </p>
          <details style={{ marginTop: 8 }}>
            <summary style={{ cursor: 'pointer', fontSize: 13 }}>Show as a table</summary>
            <div style={{ overflowX: 'auto', marginTop: 8 }}>
              <table className="ds-table">
                <thead>
                  <tr>
                    <th scope="col">{by === 'day' ? 'Day (UTC)' : 'Build'}</th>
                    <th scope="col" className="num">
                      Sessions
                    </th>
                    <th scope="col" className="num">
                      Over limit
                    </th>
                    <th scope="col" className="num">
                      avg
                    </th>
                    <th scope="col" className="num">
                      p95
                    </th>
                    <th scope="col" className="num">
                      Peak
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {points.map((p) => (
                    <tr key={p.key}>
                      <td className={by === 'build' ? 'mono' : undefined}>
                        {label(p.key, by)}
                        {p.key === highlight ? ' (this build)' : ''}
                      </td>
                      <td className="num tabnum">{p.sessions}</td>
                      <td className="num tabnum">{p.overLimit}</td>
                      <td className="num tabnum">{fmt(p.series[metric.key].avg, metric.unit)}</td>
                      <td className="num tabnum">{fmt(p.series[metric.key].p95, metric.unit)}</td>
                      <td className="num tabnum">{fmt(p.series[metric.key].peak, metric.unit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </figure>
      )}
    </Panel>
  );
}
