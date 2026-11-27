// CPU and memory of one Appium session (docs/adr/0035): what the Node sampled every 2 s, as the
// latest value, the peak and the average beside a line of the whole run.

import { useEffect, useState } from 'react';
import { FieldError, Skeleton, Sparkline } from '../primitives';
import { fetchSessionMetrics } from '../api';
import type { MetricPoint, SessionMetrics } from '../types';
import { sectionHead } from './SessionEvidence';

const POLL_MS = 3_000;

type Series = {
  key: keyof Pick<MetricPoint, 'deviceCpu' | 'deviceMemMb' | 'appCpu' | 'appMemMb'>;
  label: string;
  unit: '%' | 'MB';
  color: string;
};

const SERIES: Series[] = [
  { key: 'deviceCpu', label: 'Device CPU', unit: '%', color: 'var(--chart-1)' },
  { key: 'deviceMemMb', label: 'Device memory', unit: 'MB', color: 'var(--chart-4)' },
  { key: 'appCpu', label: 'App CPU', unit: '%', color: 'var(--chart-1)' },
  { key: 'appMemMb', label: 'App memory', unit: 'MB', color: 'var(--chart-4)' },
];

const fmt = (v: number, unit: Series['unit']) =>
  unit === '%'
    ? `${v.toFixed(1)}%`
    : v >= 1024
      ? `${(v / 1024).toFixed(2)} GB`
      : `${Math.round(v)} MB`;

function Row({
  series,
  samples,
  total,
}: {
  series: Series;
  samples: MetricPoint[];
  total?: number;
}) {
  const values = samples.map((s) => s[series.key]).filter((v): v is number => v !== null);
  if (values.length === 0) return null;
  const latest = values[values.length - 1]!;
  const peak = Math.max(...values);
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const cell = { fontSize: 13, lineHeight: '20px', whiteSpace: 'nowrap' } as const;
  const muted = { ...cell, color: 'var(--text-secondary)' };
  // Wraps as a whole: label and line first, the figures below on a narrow panel.
  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        columnGap: 16,
        rowGap: 4,
        padding: '6px 0',
        borderTop: '1px solid var(--border)',
      }}
    >
      <span style={{ ...cell, display: 'flex', alignItems: 'center', gap: 8, width: 130 }}>
        <span
          aria-hidden="true"
          style={{ width: 8, height: 2, background: series.color, borderRadius: 1, flex: 'none' }}
        />
        {series.label}
      </span>
      <span style={{ flex: 'none' }}>
        <Sparkline data={values} w={160} h={28} color={series.color} />
      </span>
      <span style={{ display: 'flex', flexWrap: 'wrap', columnGap: 12 }}>
        <span className="tabnum" style={cell}>
          {fmt(latest, series.unit)}
          {total && series.unit === 'MB' ? (
            <span style={{ color: 'var(--text-muted)' }}> of {fmt(total, 'MB')}</span>
          ) : null}
        </span>
        <span className="tabnum" style={muted}>
          peak {fmt(peak, series.unit)}
        </span>
        <span className="tabnum" style={muted}>
          avg {fmt(avg, series.unit)}
        </span>
      </span>
    </div>
  );
}

export function SessionPerformance({
  sessionId,
  running,
}: {
  sessionId: string;
  running: boolean;
}) {
  const [data, setData] = useState<SessionMetrics | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let last: SessionMetrics | null = null;
    const load = () => {
      const after = last?.samples.at(-1)?.t;
      fetchSessionMetrics(sessionId, after)
        .then((next) => {
          if (!live) return;
          // Polls ask only for what is new; the whole run is kept here.
          last = last
            ? {
                ...next,
                appId: next.appId ?? last.appId,
                samples: [...last.samples, ...next.samples],
              }
            : next;
          setData(last);
          setFailure(null);
        })
        .catch((err) => {
          if (!live) return;
          // A legacy session has no request row: nothing to show, not an error.
          if ((err as { status?: number })?.status === 404) {
            setData(null);
            setFailure(null);
            return;
          }
          setFailure(err?.message ?? 'Could not load CPU and memory');
        });
    };
    load();
    const timer = running ? setInterval(load, POLL_MS) : null;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [sessionId, running]);

  const samples = data?.samples ?? [];
  const total =
    [...samples].reverse().find((s) => s.deviceMemTotalMb !== null)?.deviceMemTotalMb ?? undefined;
  const note = data?.appId ? <span className="mono">{data.appId}</span> : undefined;

  return (
    <section aria-label="Performance">
      {sectionHead('Performance', note)}
      {failure && <FieldError>{failure}</FieldError>}
      {!data && !failure && <Skeleton height={20} />}
      {data && samples.length === 0 && (
        <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
          {running
            ? 'The first samples arrive about 10 seconds into the session.'
            : 'No CPU or memory was sampled for this session. The Node samples sessions it lists session.metrics for, unless the session turned it off (xenon:metrics).'}
        </p>
      )}
      {samples.length > 0 && (
        <div>
          {SERIES.map((s) => (
            <Row
              key={s.key}
              series={s}
              samples={samples}
              total={s.key === 'deviceMemMb' ? total : undefined}
            />
          ))}
          <p style={{ margin: '8px 0 0', color: 'var(--text-muted)', fontSize: 12 }}>
            {samples.length} samples every {Math.round((data!.intervalMs ?? 2000) / 1000)} s. CPU is
            a share of the whole device; app figures need the app's process to be running.
            {data!.platform === 'ios' ? ' iPhones report device CPU only.' : ''}
          </p>
        </div>
      )}
    </section>
  );
}
