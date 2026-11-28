// The organisation's session history on the v1 API (EXE-012, EXE-019): the Sessions page with its
// totals, filters and export, and the Builds page, which groups sessions by `xenon:build`.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  Btn,
  CountChips,
  STATE_COLOR,
  StatusDot,
  EmptyState,
  FieldError,
  IconBuilds,
  IconCopy,
  IconDownload,
  IconSearch,
  IconSessions,
  Input,
  LoadError,
  Panel,
  Platform as PlatformBadge,
  Skeleton,
  Status,
  StatusBadge,
} from '../primitives';
import type { StateTone } from '../primitives';
import { Page, sectionStyle } from './Account';
import { FilterPill } from './Sessions';
import { SessionEvidence } from './SessionEvidence';
import { Player } from './Recordings';
import {
  downloadRuns,
  fetchFailedRuns,
  fetchRunPage,
  fetchRunSummary,
  fetchV1Build,
  fetchV1Builds,
} from '../api';
import type { BuildDevice, BuildSummary, RunFilter, RunSession, RunSummary } from '../api';
import { formatDur, relTime } from '../format';

type Period = '24h' | '7d' | '30d' | 'all';
const PERIODS: [Period, string][] = [
  ['24h', 'Last 24 hours'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['all', 'All time'],
];
const PERIOD_MS: Record<Exclude<Period, 'all'>, number> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};
const PERIOD_WORDS: Record<Exclude<Period, 'all'>, string> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
};
const sinceOf = (p: Period): string | undefined =>
  p === 'all' ? undefined : new Date(Date.now() - PERIOD_MS[p]).toISOString();

const STATUS_OPTIONS: [string, string][] = [
  ['', 'All'],
  ['passed', 'Passed'],
  ['failed', 'Failed'],
  ['running', 'Running'],
  ['other', 'No verdict'],
];
const STATUS_CHIP_TONE: Record<string, StateTone | undefined> = {
  passed: 'ok',
  failed: 'error',
  running: 'busy',
  other: 'off',
};

const BUILD_TONE: Record<BuildSummary['status'], { tone: StateTone; label: string }> = {
  running: { tone: 'busy', label: 'Running' },
  failed: { tone: 'error', label: 'Failed' },
  passed: { tone: 'ok', label: 'Passed' },
  other: { tone: 'off', label: 'No verdict' },
};

/** The legacy path's statuses read as the v1 ones (the Hub buckets them the same way). */
const statusWord = (status: string): string =>
  ({ success: 'passed', passed: 'passed', ended: 'passed', error: 'failed', timeout: 'failed' })[
    status
  ] ?? status;

const titleOf = (s: RunSession) => s.name ?? s.id.slice(0, 8);
const rate = (passed: number, failed: number) =>
  passed + failed > 0 ? Math.round((passed / (passed + failed)) * 100) : null;

// ───────── Summary tiles ─────────

function Tile({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return (
    <div
      style={{
        flex: '1 1 160px',
        minWidth: 0,
        padding: 16,
        border: '1px solid var(--line)',
        borderRadius: 12,
        background: 'var(--surface-raised)',
      }}
    >
      <div style={{ fontSize: 14, color: 'var(--text-secondary)' }}>{label}</div>
      <div
        className="tabnum"
        style={{ fontSize: 24, lineHeight: '32px', fontWeight: 600, marginTop: 4 }}
      >
        {value}
      </div>
      <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)', minHeight: 16 }}>
        {note}
      </div>
    </div>
  );
}

function SummaryTiles({
  summary,
  periodWords,
}: {
  summary: RunSummary | null;
  /** The period in words for the comparison ("7 days"); null for none. */
  periodWords: string | null;
}) {
  if (!summary) {
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }} aria-busy="true">
        {['Pass rate', 'Failed', 'Running now', 'Median length'].map((l) => (
          <Tile key={l} label={l} value="—" />
        ))}
      </div>
    );
  }
  const { current, previous, runningNow } = summary;
  const now = rate(current.passed, current.failed);
  const before = previous ? rate(previous.passed, previous.failed) : null;
  let note: string;
  if (now !== null && before !== null && periodWords) {
    const d = now - before;
    note =
      d === 0
        ? `No change on the ${periodWords} before`
        : `${d > 0 ? '+' : '−'}${Math.abs(d)} points on the ${periodWords} before`;
  } else if (now !== null) {
    note = `${current.passed} of ${current.passed + current.failed} passed`;
  } else {
    note = 'No finished sessions';
  }
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
      <Tile label="Pass rate" value={now === null ? '—' : `${now}%`} note={note} />
      <Tile
        label="Failed"
        value={current.failed.toLocaleString()}
        note={`of ${current.total.toLocaleString()} sessions`}
      />
      <Tile label="Running now" value={runningNow.toLocaleString()} />
      <Tile
        label="Median length"
        value={current.medianDurationMs === null ? '—' : formatDur(current.medianDurationMs)}
        note="of ended sessions"
      />
    </div>
  );
}

// ───────── Results panel ─────────

const sentence = (code: string) => {
  const t = code.replace(/_/g, ' ').toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/**
 * The page's verdict: pass rate and its change, the numbers beside it, sessions per day as one
 * stacked bar each, and the commonest reasons sessions failed (a click filters to them).
 */
function ResultsPanel({
  summary,
  periodWords,
  onReason,
}: {
  summary: RunSummary | null;
  periodWords: string | null;
  onReason: (category: string) => void;
}) {
  if (!summary) {
    return (
      <Panel style={sectionStyle}>
        <Skeleton height={140} />
      </Panel>
    );
  }
  const { current, previous, runningNow, daily, failureCategories } = summary;
  const now = rate(current.passed, current.failed);
  const before = previous ? rate(previous.passed, previous.failed) : null;
  const delta = now !== null && before !== null && periodWords ? now - before : null;
  const maxDay = Math.max(1, ...(daily ?? []).map((d) => d.passed + d.failed));
  const maxReason = Math.max(1, ...failureCategories.map((c) => c.count));
  const every = Math.max(1, Math.ceil((daily?.length ?? 1) / 8));
  const stat = (label: string, value: ReactNode, note?: string, bad?: boolean) => (
    <div>
      <dt style={{ fontSize: 12, color: 'var(--text-muted)' }}>{label}</dt>
      <dd
        className="tabnum"
        style={{
          margin: '2px 0 0',
          fontSize: 18,
          lineHeight: '24px',
          fontWeight: 600,
          color: bad ? 'var(--state-error)' : undefined,
        }}
      >
        {value}
      </dd>
      {note && <dd style={{ margin: 0, fontSize: 11, color: 'var(--text-muted)' }}>{note}</dd>}
    </div>
  );
  return (
    <section
      aria-label="Results"
      className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_340px] bg-raised border border-line rounded-card overflow-hidden"
      style={sectionStyle}
    >
      <div className="min-w-0 p-5 flex flex-col gap-5">
        <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
          <div>
            <div className="text-sm leading-5 text-text-secondary">Pass rate</div>
            <div className="tabnum mt-1 text-[34px] leading-10 font-semibold tracking-[-1px]">
              {now === null ? '—' : `${now}%`}
            </div>
            <div
              className="text-xs leading-4 font-medium"
              style={{
                color:
                  delta === null || delta === 0
                    ? 'var(--text-muted)'
                    : delta > 0
                      ? 'var(--state-ok)'
                      : 'var(--state-error)',
              }}
            >
              {delta !== null
                ? delta === 0
                  ? `No change on the ${periodWords} before`
                  : `${delta > 0 ? '+' : '−'}${Math.abs(delta)} points on the ${periodWords} before`
                : now !== null
                  ? `${current.passed} of ${current.passed + current.failed} passed`
                  : 'No finished sessions'}
            </div>
          </div>
          <dl className="m-0 flex flex-wrap gap-x-6 gap-y-3 sm:border-l sm:border-line sm:pl-6">
            {stat(
              'Failed',
              current.failed.toLocaleString(),
              `of ${current.total.toLocaleString()} sessions`,
              current.failed > 0,
            )}
            {stat('Running now', runningNow.toLocaleString())}
            {stat(
              'Median length',
              current.medianDurationMs === null ? '—' : formatDur(current.medianDurationMs),
              'of ended sessions',
            )}
          </dl>
        </div>
        {daily && daily.length > 0 && (
          <div>
            <div
              role="img"
              aria-label="Sessions per day, passed and failed"
              className="flex h-24 items-end gap-1.5"
            >
              {daily.map((d) => {
                const total = d.passed + d.failed;
                return (
                  <div
                    key={d.day}
                    className="flex h-full min-w-0 flex-1 flex-col justify-end"
                    title={`${d.day}: ${d.passed} passed, ${d.failed} failed`}
                  >
                    <div
                      className="flex flex-col overflow-hidden rounded-[3px]"
                      style={{ height: `${(total / maxDay) * 100}%`, minHeight: total ? 3 : 0 }}
                    >
                      <div
                        style={{
                          height: `${total ? (d.failed / total) * 100 : 0}%`,
                          minHeight: d.failed ? 2 : 0,
                          background: 'var(--state-error)',
                        }}
                      />
                      <div className="flex-1" style={{ background: 'var(--line-strong)' }} />
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="mt-1 flex gap-1.5">
              {daily.map((d, i) => (
                <div key={d.day} className="flex-1 min-w-0 text-center text-[11px] text-text-faint">
                  {i % every === 0
                    ? new Date(`${d.day}T00:00:00Z`).toLocaleDateString(undefined, {
                        day: 'numeric',
                        month: 'short',
                        timeZone: 'UTC',
                      })
                    : ''}
                </div>
              ))}
            </div>
            <div className="mt-2 flex gap-4 text-xs text-text-muted">
              <span className="inline-flex items-center gap-1.5">
                <span
                  style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--line-strong)' }}
                />
                Passed
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--state-error)' }}
                />
                Failed
              </span>
              <span className="ml-auto">Days in UTC</span>
            </div>
          </div>
        )}
      </div>
      <div className="min-w-0 border-t border-line lg:border-t-0 lg:border-l flex flex-col">
        <div className="px-5 pt-4 pb-2 text-[14px] font-semibold">Top failure reasons</div>
        {failureCategories.length === 0 ? (
          <p className="m-0 px-5 pb-4 text-sm text-text-muted">
            {current.failed === 0
              ? 'Nothing failed in this range.'
              : 'No failure has a category yet.'}
          </p>
        ) : (
          <ul className="m-0 p-0 list-none px-2 pb-3">
            {failureCategories.map((c) => (
              <li key={c.category}>
                <button
                  type="button"
                  onClick={() => onReason(c.category)}
                  title={`Show sessions that failed with ${sentence(c.category).toLowerCase()}`}
                  className="w-full flex flex-col gap-1.5 rounded-control px-3 py-2 text-left hover:bg-canvas transition-colors duration-150"
                >
                  <span className="flex w-full items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-medium text-ink">
                      {sentence(c.category)}
                    </span>
                    <span className="tabnum font-medium">{c.count}</span>
                  </span>
                  <span className="h-1 w-full overflow-hidden rounded-full bg-inset">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${(c.count / maxReason) * 100}%`,
                        background: 'var(--state-error)',
                        opacity: 0.7,
                      }}
                    />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

// ───────── Session table ─────────

/** Loads the filtered sessions a page at a time; `filter` changing starts over. */
function useRunPages(filter: RunFilter) {
  const [sessions, setSessions] = useState<RunSession[]>([]);
  const [next, setNext] = useState<{ before: string; beforeId: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const call = useRef(0);
  const key = JSON.stringify(filter);

  const load = useCallback(
    async (cursor: { before: string; beforeId: string } | null) => {
      const mine = ++call.current;
      setLoading(true);
      try {
        const page = await fetchRunPage(JSON.parse(key), cursor);
        if (mine !== call.current) return;
        setSessions((prev) => (cursor ? [...prev, ...page.sessions] : page.sessions));
        setNext(page.next);
        setError(null);
      } catch (err) {
        if (mine === call.current) setError(err as Error);
      } finally {
        if (mine === call.current) setLoading(false);
      }
    },
    [key],
  );

  useEffect(() => {
    setSessions([]);
    void load(null);
  }, [load]);

  return {
    sessions,
    loading,
    error,
    more: next ? () => load(next) : null,
    reload: () => load(null),
  };
}

function SessionTable({
  filter,
  onTag,
  onBuild,
  empty,
  hideBuild,
}: {
  filter: RunFilter;
  /** Inside one build, its name on every row says nothing. */
  hideBuild?: boolean;
  onTag?: (tag: string) => void;
  onBuild?: (build: string) => void;
  empty: ReactNode;
}) {
  const { sessions, loading, error, more } = useRunPages(filter);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = sessions.find((s) => s.id === openId) ?? null;
  const linkStyle: CSSProperties = {
    background: 'none',
    border: 0,
    padding: 0,
    font: 'inherit',
    cursor: 'pointer',
    textAlign: 'left',
    color: 'var(--text-primary)',
  };

  return (
    <>
      {open && (
        <SessionEvidence
          key={open.id}
          session={open}
          onClose={() => setOpenId(null)}
          recording={open.recording ? <Player session={open} /> : undefined}
        />
      )}
      {error && <LoadError error={error} />}
      {loading && sessions.length === 0 && (
        <div
          aria-busy="true"
          style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
        >
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={20} />
          ))}
        </div>
      )}
      {!loading && !error && sessions.length === 0 && empty}
      {sessions.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col">Session</th>
                <th scope="col">Status</th>
                {!hideBuild && <th scope="col">Build</th>}
                <th scope="col">Device</th>
                <th scope="col">Started</th>
                <th scope="col" className="num">
                  Length
                </th>
                <th scope="col">Tags</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr
                  key={s.id}
                  style={openId === s.id ? { background: 'var(--surface-inset)' } : undefined}
                >
                  <td style={{ maxWidth: 360 }}>
                    <button
                      type="button"
                      onClick={() => setOpenId(s.id)}
                      className={s.name ? 'primary' : 'primary mono'}
                      title={s.name ? `Open ${s.name}` : s.id}
                      style={linkStyle}
                    >
                      {titleOf(s)}
                    </button>
                    {s.failureReason && (
                      <div
                        title={s.failureReason}
                        style={{
                          fontSize: 12,
                          color: 'var(--text-muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {s.failureReason}
                      </div>
                    )}
                  </td>
                  <td>
                    {['passed', 'failed', 'running'].includes(statusWord(s.status)) ? (
                      <StatusBadge status={statusWord(s.status)} size="sm" />
                    ) : (
                      <Status tone="off" size="sm">
                        <span title={s.status}>No verdict</span>
                      </Status>
                    )}
                  </td>
                  {!hideBuild && (
                    <td>
                      {s.build ? (
                        onBuild ? (
                          <button
                            type="button"
                            onClick={() => onBuild(s.build!)}
                            title={`Show build ${s.build}`}
                            style={{
                              ...linkStyle,
                              color: 'var(--text-secondary)',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {s.build}
                          </button>
                        ) : (
                          <span style={{ color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                            {s.build}
                          </span>
                        )
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                  )}
                  <td>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <PlatformBadge os={s.platform} size={14} />
                      <span style={{ whiteSpace: 'nowrap' }}>{s.deviceName ?? s.udid}</span>
                      {s.version && (
                        <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                          {s.version}
                        </span>
                      )}
                    </div>
                  </td>
                  <td
                    className="tabnum"
                    style={{ whiteSpace: 'nowrap' }}
                    title={new Date(s.startedAt).toLocaleString()}
                  >
                    {relTime(s.startedAt)}
                  </td>
                  <td className="num" style={{ whiteSpace: 'nowrap' }}>
                    {s.endedAt ? formatDur(s.endedAt - s.startedAt) : '—'}
                  </td>
                  <td>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {s.tags.map((t) => (
                        <button
                          key={t}
                          type="button"
                          onClick={onTag ? () => onTag(t) : undefined}
                          disabled={!onTag}
                          title={onTag ? `Show sessions tagged ${t}` : undefined}
                          className="mono"
                          style={{
                            fontSize: 12,
                            lineHeight: '18px',
                            padding: '0 6px',
                            border: '1px solid var(--line)',
                            borderRadius: 4,
                            background: 'var(--surface-raised)',
                            color: 'var(--text-secondary)',
                            cursor: onTag ? 'pointer' : 'default',
                          }}
                        >
                          {t}
                        </button>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {more && (
        <div style={{ padding: 12, display: 'flex', justifyContent: 'center' }}>
          <Btn variant="secondary" size="md" onClick={more} disabled={loading}>
            {loading ? 'Loading…' : 'Show older sessions'}
          </Btn>
        </div>
      )}
    </>
  );
}

/** The summary of `filter`, refreshed; `null` asks for nothing (and answers null). */
function useSummary(filter: RunFilter | null): RunSummary | null {
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const key = JSON.stringify(filter);
  useEffect(() => {
    let live = true;
    setSummary(null);
    if (key === 'null') return;
    const load = () =>
      fetchRunSummary(JSON.parse(key))
        .then((s) => live && setSummary(s))
        .catch(() => undefined);
    void load();
    // Running sessions finish while the page is open.
    const timer = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key]);
  return summary;
}

function ExportButtons({
  filter,
  onMessage,
}: {
  filter: RunFilter;
  onMessage: (m: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (format: 'csv' | 'json') => {
    setBusy(true);
    try {
      const { truncated } = await downloadRuns(filter, format);
      onMessage(
        truncated
          ? 'Exported the newest 5,000 sessions; narrow the filters for the rest.'
          : `Exported as ${format.toUpperCase()}.`,
      );
    } catch (err: any) {
      onMessage(err?.message ?? 'The export failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    // One item in the toolbar, so CSV and JSON wrap together, never one without the other.
    <span style={{ display: 'inline-flex', gap: 4, flex: 'none' }}>
      <Btn
        variant="secondary"
        size="md"
        icon={<IconDownload size={16} />}
        disabled={busy}
        onClick={() => run('csv')}
      >
        Export CSV
      </Btn>
      <Btn variant="ghost" size="md" disabled={busy} onClick={() => run('json')}>
        JSON
      </Btn>
    </span>
  );
}

const toolbar: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  padding: 12,
  borderBottom: '1px solid var(--line)',
};

/** A removable filter the page set from a click (a tag, a build): word and value, and a cross. */
function ActiveFilter({
  label,
  value,
  onClear,
}: {
  label: string;
  value: string;
  onClear: () => void;
}) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        height: 32,
        padding: '0 4px 0 10px',
        border: '1px solid var(--line-strong)',
        borderRadius: 6,
        background: 'var(--surface-inset)',
        fontSize: 14,
      }}
    >
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span className="mono" style={{ color: 'var(--text-primary)' }}>
        {value}
      </span>
      <Btn
        variant="ghost"
        size="sm"
        title={`Clear the ${label.toLowerCase()} filter`}
        onClick={onClear}
      >
        ×
      </Btn>
    </span>
  );
}

// ───────── Sessions page ─────────

export function SessionsPage({
  initialFilter,
  onOpenBuild,
}: {
  initialFilter?: { q?: string; build?: string };
  onOpenBuild?: (name: string) => void;
}) {
  const [period, setPeriod] = useState<Period>(initialFilter?.build ? 'all' : '7d');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState(initialFilter?.q ?? '');
  const [q, setQ] = useState(initialFilter?.q ?? '');
  const [tag, setTag] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [build, setBuild] = useState<string | null>(initialFilter?.build ?? null);
  const [message, setMessage] = useState<string | null>(null);
  // `since` is taken when the period changes, not on every render.
  const [since, setSince] = useState(() => sinceOf(period));
  useEffect(() => setSince(sinceOf(period)), [period]);
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const unfiltered: RunFilter = {
    ...(q ? { q } : {}),
    ...(tag ? { tag } : {}),
    ...(category ? { category } : {}),
    ...(build ? { build } : {}),
    ...(since ? { since } : {}),
  };
  const filter: RunFilter = {
    ...(status ? { status: status as RunFilter['status'] } : {}),
    ...unfiltered,
  };
  // The status buttons count every status, so their numbers come from the summary without one.
  const all = useSummary(unfiltered);
  const statusCounts: Record<string, number | undefined> = all
    ? {
        '': all.current.total,
        passed: all.current.passed,
        failed: all.current.failed,
        running: all.current.running,
        other: all.current.other,
      }
    : {};

  return (
    <Page
      title="Sessions"
      subtitle="Every session your organisation ran, with its result and evidence"
    >
      <ResultsPanel
        summary={all}
        periodWords={
          period === 'all' || q || tag || category || build ? null : PERIOD_WORDS[period]
        }
        onReason={(c) => {
          setStatus('failed');
          setCategory(c);
        }}
      />
      <Panel noPad style={sectionStyle}>
        <div
          role="tablist"
          aria-label="Status"
          className="flex gap-1 overflow-x-auto border-b border-line px-3"
        >
          {STATUS_OPTIONS.map(([key, label]) => {
            const on = status === key;
            const n = statusCounts[key];
            return (
              <button
                key={key || 'all'}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setStatus(key)}
                className={`relative h-11 flex-none inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ${
                  on ? 'text-ink' : 'text-text-muted hover:text-ink'
                }`}
              >
                {STATUS_CHIP_TONE[key] && (
                  <StatusDot color={STATE_COLOR[STATUS_CHIP_TONE[key]!]} size={6} />
                )}
                {key === '' ? 'All sessions' : label}
                {n !== undefined && (
                  <span
                    className={`tabnum text-xs ${on ? 'text-text-secondary' : 'text-text-faint'}`}
                  >
                    {n.toLocaleString()}
                  </span>
                )}
                {on && <span className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-ink" />}
              </button>
            );
          })}
        </div>
        <div style={toolbar}>
          <FilterPill
            label="period"
            value={period}
            setValue={(v) => setPeriod(v as Period)}
            options={PERIODS}
          />
          {build && <ActiveFilter label="Build" value={build} onClear={() => setBuild(null)} />}
          {tag && <ActiveFilter label="Tag" value={tag} onClear={() => setTag(null)} />}
          {category && (
            <ActiveFilter
              label="Failure"
              value={sentence(category)}
              onClear={() => setCategory(null)}
            />
          )}
          <Input
            icon={<IconSearch size={14} />}
            placeholder="Search name, device, failure"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
          />
          <span style={{ flex: 1 }} />
          <ExportButtons filter={filter} onMessage={setMessage} />
        </div>
        {message && (
          <div
            role="status"
            style={{ padding: '8px 12px', fontSize: 14, color: 'var(--text-secondary)' }}
          >
            {message}
          </div>
        )}
        <SessionTable
          filter={filter}
          onTag={setTag}
          onBuild={onOpenBuild ?? setBuild}
          empty={
            <EmptyState
              icon={IconSessions}
              title="No sessions match"
              note="Sessions appear here once they start. Change the period or clear a filter to see more."
            />
          }
        />
      </Panel>
    </Page>
  );
}

// ───────── Builds page ─────────

export function BuildsPage({ initialBuild }: { initialBuild?: string | null }) {
  const [open, setOpen] = useState<string | null>(initialBuild ?? null);
  return open ? (
    <BuildView name={open} onBack={() => setOpen(null)} />
  ) : (
    <BuildList onOpen={setOpen} />
  );
}

function BuildList({ onOpen }: { onOpen: (name: string) => void }) {
  const [period, setPeriod] = useState<Period>('30d');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [builds, setBuilds] = useState<BuildSummary[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => {
    let live = true;
    setBuilds(null);
    fetchV1Builds({ q: q || undefined, since: sinceOf(period) })
      .then((b) => live && (setBuilds(b), setError(null)))
      .catch((err) => live && setError(err));
    return () => {
      live = false;
    };
  }, [q, period]);

  return (
    <Page title="Builds" subtitle="Sessions grouped by the xenon:build capability">
      <Panel noPad style={sectionStyle}>
        <div style={toolbar}>
          <FilterPill
            label="active"
            value={period}
            setValue={(v) => setPeriod(v as Period)}
            options={PERIODS}
          />
          <Input
            icon={<IconSearch size={14} />}
            placeholder="Search builds"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
          />
        </div>
        {error && <LoadError error={error} />}
        {!builds && !error && (
          <div
            aria-busy="true"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
          >
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {builds && builds.length === 0 && (
          <EmptyState
            icon={IconBuilds}
            title="No builds"
            note="A session joins a build when it sets the capability xenon:build (or the plugin's xe:build). Change the period to see older builds."
          />
        )}
        {builds && builds.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Build</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="num">
                    Sessions
                  </th>
                  <th scope="col" className="num">
                    Passed
                  </th>
                  <th scope="col" className="num">
                    Failed
                  </th>
                  <th scope="col" className="num">
                    Pass rate
                  </th>
                  <th scope="col">Last activity</th>
                </tr>
              </thead>
              <tbody>
                {builds.map((b) => {
                  const r = rate(b.passed, b.failed);
                  return (
                    <tr key={b.name}>
                      <td>
                        <button
                          type="button"
                          className="primary"
                          onClick={() => onOpen(b.name)}
                          style={{
                            background: 'none',
                            border: 0,
                            padding: 0,
                            font: 'inherit',
                            cursor: 'pointer',
                            color: 'var(--text-primary)',
                            textAlign: 'left',
                          }}
                        >
                          {b.name}
                        </button>
                      </td>
                      <td>
                        <Status tone={BUILD_TONE[b.status].tone} size="sm">
                          {BUILD_TONE[b.status].label}
                        </Status>
                      </td>
                      <td className="num tabnum">{b.total}</td>
                      <td className="num tabnum">{b.passed}</td>
                      <td className="num tabnum">{b.failed}</td>
                      <td className="num tabnum">{r === null ? '—' : `${r}%`}</td>
                      <td className="tabnum" title={new Date(b.lastActivityAt).toLocaleString()}>
                        {relTime(Date.parse(b.lastActivityAt))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </Page>
  );
}

function BuildView({ name, onBack }: { name: string; onBack: () => void }) {
  const [build, setBuild] = useState<BuildSummary | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const [device, setDevice] = useState('');
  const [tag, setTag] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  useEffect(() => {
    let live = true;
    fetchV1Build(name)
      .then((b) => live && setBuild(b))
      .catch((err) => live && setError(err));
    return () => {
      live = false;
    };
  }, [name]);
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  // A test on several phones runs one session per phone: the device is what tells them apart.
  const devices = build?.devices ?? [];
  const unfiltered: RunFilter = {
    build: name,
    ...(device ? { device } : {}),
    ...(tag ? { tag } : {}),
    ...(q ? { q } : {}),
  };
  const filter: RunFilter = {
    ...(status ? { status: status as RunFilter['status'] } : {}),
    ...unfiltered,
  };
  // The status chips count every status of what the device and search leave in.
  const all = useSummary(unfiltered);
  const narrowed = useSummary(status ? filter : null);
  const summary = status ? narrowed : all;
  const statusCounts: Record<string, number | undefined> = all
    ? {
        '': all.current.total,
        passed: all.current.passed,
        failed: all.current.failed,
        running: all.current.running,
        other: all.current.other,
      }
    : {};
  const deviceTone = (d: BuildDevice): StateTone =>
    d.failed > 0 ? 'error' : d.running > 0 ? 'warn' : d.passed > 0 ? 'ok' : 'off';

  /** Every failed session of the build, not just the loaded page: one per line, with its reason. */
  const copyFailed = async () => {
    setCopying(true);
    try {
      const { sessions, truncated } = await fetchFailedRuns(unfiltered);
      if (sessions.length === 0) {
        setMessage(
          device || q || tag ? 'No failed sessions match.' : 'No failed sessions in this build.',
        );
        return;
      }
      const text = sessions
        .map((s) => `${titleOf(s)}${s.failureReason ? ` — ${s.failureReason}` : ''}`)
        .join('\n');
      await navigator.clipboard.writeText(text);
      setMessage(
        `Copied ${sessions.length} failed session${sessions.length === 1 ? '' : 's'}${truncated ? ' (the newest 5,000)' : ''}.`,
      );
    } catch (err: any) {
      setMessage(err?.message ?? 'Could not copy the failed sessions');
    } finally {
      setCopying(false);
    }
  };

  return (
    <Page
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          {name}
          {build && (
            <Status tone={BUILD_TONE[build.status].tone}>{BUILD_TONE[build.status].label}</Status>
          )}
        </span>
      }
      subtitle={
        build
          ? `Started ${new Date(build.startedAt).toLocaleString()}${
              devices.length > 1 ? ` · ${devices.length} devices` : ''
            }`
          : undefined
      }
    >
      <div>
        <Btn variant="ghost" size="sm" onClick={onBack}>
          ← All builds
        </Btn>
      </div>
      {error && <FieldError>{error.message}</FieldError>}
      <SummaryTiles summary={summary} periodWords={null} />
      <Panel noPad style={sectionStyle}>
        <div style={toolbar}>
          <CountChips
            label="Status"
            value={status}
            onChange={setStatus}
            options={STATUS_OPTIONS.map(([key, label]) => ({
              key,
              label,
              count: statusCounts[key],
              tone: STATUS_CHIP_TONE[key],
            }))}
          />
          {devices.length > 1 && (
            <CountChips
              label="Device"
              value={device}
              onChange={setDevice}
              options={[
                { key: '', label: 'All devices', count: build?.total },
                ...devices.map((d) => ({
                  key: d.udid,
                  label: d.name,
                  count: d.total,
                  tone: deviceTone(d),
                })),
              ]}
            />
          )}
          {tag && <ActiveFilter label="Tag" value={tag} onClear={() => setTag(null)} />}
          <Input
            icon={<IconSearch size={14} />}
            placeholder="Search name, device, failure"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
          />
          <span style={{ flex: 1 }} />
          <Btn
            variant="secondary"
            size="md"
            icon={<IconCopy size={16} />}
            disabled={copying || (all?.current.failed ?? 0) === 0}
            onClick={copyFailed}
          >
            Copy failed sessions
          </Btn>
          <ExportButtons filter={filter} onMessage={setMessage} />
        </div>
        {message && (
          <div
            role="status"
            style={{ padding: '8px 12px', fontSize: 14, color: 'var(--text-secondary)' }}
          >
            {message}
          </div>
        )}
        <SessionTable
          filter={filter}
          onTag={setTag}
          hideBuild
          empty={<EmptyState icon={IconSessions} title="No sessions match" compact />}
        />
      </Panel>
    </Page>
  );
}
