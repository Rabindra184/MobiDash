// The organisation's session history on the v1 API (EXE-012, EXE-019): the Sessions page with its
// totals, filters and export, and the Builds page, which groups sessions by `xenon:build`.

import { resultCard } from '../testResultsModel';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import {
  Btn,
  STATE_COLOR,
  StatusDot,
  EmptyState,
  FieldError,
  IconBuilds,
  IconChevRight,
  IconCopy,
  IconDownload,
  IconSearch,
  IconSessions,
  IconVideo,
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
import { FilterPill, stickyTh } from './Sessions';
import { SessionEvidence } from './SessionEvidence';
import { Player } from './RecordingPlayer';
import { PerformanceTrend } from './PerformanceTrend';
import { BuildSource } from './BuildSource';
import { TestsPanel } from './BuildTests';
import {
  downloadRuns,
  fetchFailedRuns,
  fetchRecentManualSessions,
  fetchRunPage,
  fetchRunSummary,
  fetchV1Build,
  fetchV1Builds,
  keepSession,
} from '../api';
import type {
  BuildDevice,
  BuildSummary,
  RecentManualSession,
  RunFilter,
  RunSession,
  RunSummary,
} from '../api';
import type { V1Session } from '../types';
import { buildKey, padDays } from '../runModel';
import { deletedIn, failureWords, manualStatus } from '../manualSessionModel';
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

/** One line, cut with an ellipsis: the full text goes in the element's title. */
const truncate: CSSProperties = {
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};
/** Build names are often a commit hash: past this they are cut, so they never take the row. */
const BUILD_NAME_MAX = 180;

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

/** Test runs by default: a manual session (take control) is listed only once its tester kept it. */
type Origin = NonNullable<RunFilter['origin']>;
const ORIGIN_OPTIONS: [Origin, string][] = [
  ['test', 'Tests'],
  ['manual', 'Manual'],
  ['all', 'All'],
];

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
const RESULT_COLOR = {
  Passed: 'var(--state-ok)',
  Failed: 'var(--state-error)',
  Running: 'var(--state-busy)',
  'No verdict': 'var(--state-off)',
} as const;

const rate = (passed: number, failed: number) =>
  passed + failed > 0 ? Math.round((passed / (passed + failed)) * 100) : null;

// ───────── Results panel ─────────

const sentence = (code: string) => {
  const t = code.replace(/_/g, ' ').toLowerCase();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

/**
 * Sessions per UTC day as one stacked bar each, failed on top of passed, with a legend: the one
 * day chart of the Sessions and Builds pages. `daily` already has every day of the period.
 */
function DayChart({ daily }: { daily: { day: string; passed: number; failed: number }[] }) {
  const maxDay = Math.max(1, ...daily.map((d) => d.passed + d.failed));
  const every = Math.max(1, Math.ceil(daily.length / 8));
  return (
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
              title={`${d.day}: ${total ? `${d.passed} passed, ${d.failed} failed` : 'no finished sessions'}`}
            >
              {total ? (
                <div
                  className="flex flex-col overflow-hidden rounded-[3px]"
                  style={{ height: `${(total / maxDay) * 100}%`, minHeight: 3 }}
                >
                  <div
                    style={{
                      height: `${(d.failed / total) * 100}%`,
                      minHeight: d.failed ? 2 : 0,
                      background: 'var(--state-error)',
                    }}
                  />
                  <div className="flex-1" style={{ background: 'var(--line-strong)' }} />
                </div>
              ) : (
                // An empty day keeps its place on the axis without reading as a value.
                <div className="h-px w-full bg-line" />
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex gap-1.5">
        {daily.map((d, i) => (
          <div
            key={d.day}
            className="min-w-0 flex-1 whitespace-nowrap text-center text-xs text-text-muted"
          >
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
  );
}

/**
 * The page's verdict: pass rate and its change, the numbers beside it, sessions per day as one
 * stacked bar each, and the commonest reasons sessions failed (a click filters to them).
 */
function ResultsPanel({
  summary,
  periodWords,
  since,
  onReason,
  onOverLimit,
}: {
  summary: RunSummary | null;
  periodWords: string | null;
  /** Start of the period, so the chart has a bar for every day of it. */
  since: string | undefined;
  onReason: (category: string) => void;
  /** Shows only the sessions over their performance limits. */
  onOverLimit?: () => void;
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
  const maxReason = Math.max(1, ...failureCategories.map((c) => c.count));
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
          color: bad ? 'var(--state-error-text)' : undefined,
        }}
      >
        {value}
      </dd>
      {note && <dd style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>{note}</dd>}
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
                      ? 'var(--state-ok-text)'
                      : 'var(--state-error-text)',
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
            {(current.overLimit ?? 0) > 0 && (
              <div>
                <dt style={{ fontSize: 12, color: 'var(--text-muted)' }}>Over limit</dt>
                <dd style={{ margin: '2px 0 0' }}>
                  <button
                    type="button"
                    onClick={onOverLimit}
                    title="Show the sessions over their CPU or memory limits"
                    className="tabnum"
                    style={{
                      background: 'none',
                      border: 0,
                      padding: 0,
                      cursor: 'pointer',
                      fontSize: 18,
                      lineHeight: '24px',
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 6,
                    }}
                  >
                    <StatusDot color={STATE_COLOR.warn} size={8} />
                    {current.overLimit!.toLocaleString()}
                  </button>
                </dd>
                <dd style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>
                  CPU or memory limits
                </dd>
              </div>
            )}
          </dl>
        </div>
        {daily && daily.length > 0 && <DayChart daily={padDays(daily, since, Date.now())} />}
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

/** Loads the filtered sessions a page at a time; `filter` or `refresh` changing starts over. */
function useRunPages(filter: RunFilter, refresh = 0) {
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
  }, [load, refresh]);

  return {
    sessions,
    loading,
    error,
    more: next ? () => load(next) : null,
    reload: () => load(null),
  };
}

/**
 * The session a link names, when it is not among the loaded rows: one search by its id (the list's
 * `q` matches ids, and leaves out sessions hidden from the caller), keeping the exact match only.
 */
function useLinkedRun(id: string | null, loaded: RunSession[], loading: boolean) {
  const [found, setFound] = useState<{ id: string; session: RunSession | null } | null>(null);
  const onPage = id !== null && loaded.some((s) => s.id === id);
  useEffect(() => {
    if (!id || onPage || loading || found?.id === id) return;
    let live = true;
    // Any origin: a link may name a kept manual session while the list shows tests.
    fetchRunPage({ q: id, origin: 'all' }, null, 20)
      .then((page) => {
        if (live) setFound({ id, session: page.sessions.find((s) => s.id === id) ?? null });
      })
      .catch(() => {
        // Unreachable is not "not there": leave the id in place and show no panel.
      });
    return () => {
      live = false;
    };
  }, [id, onPage, loading, found?.id]);
  const mine = id !== null && found?.id === id;
  return {
    session: mine ? found.session : null,
    missing: mine && !onPage && found.session === null,
  };
}

function SessionTable({
  filter,
  onTag,
  onBuild,
  empty,
  hideBuild,
  stickyHeader,
  onInspect,
  openId: linkedId,
  openAt,
  onOpenChange,
  refresh,
}: {
  filter: RunFilter;
  /**
   * A moment to open the session's evidence at (a test's start): its timeline marks the entry
   * there and its recording starts there.
   */
  openAt?: string | null;
  /** Changing it loads the list again (a manual session was just kept). */
  refresh?: number;
  /** The session whose evidence is open, when the address bar holds it (`#/sessions/<id>`). */
  openId?: string | null;
  onOpenChange?: (id: string | null, opts?: { replace?: boolean }) => void;
  /** Opens the live inspector attached to a running session, read only (ADR-0042). */
  onInspect?: (session: V1Session) => void;
  /** Inside one build, its name on every row says nothing. */
  hideBuild?: boolean;
  /**
   * Header pinned to the page's scroll: only where the table has the page's width (Sessions).
   * In a narrower panel (a build's page) a long name widens the table past the panel, so it
   * keeps a sideways scroll of its own, and a scroll container is what a sticky cell sticks to.
   */
  stickyHeader?: boolean;
  onTag?: (tag: string) => void;
  onBuild?: (build: string) => void;
  empty: ReactNode;
}) {
  const th = stickyHeader ? stickyTh : undefined;
  const { sessions, loading, error, more } = useRunPages(filter, refresh);
  const [ownOpenId, setOwnOpenId] = useState<string | null>(null);
  const linked = onOpenChange !== undefined;
  const openId = linked ? (linkedId ?? null) : ownOpenId;
  const setOpenId = (id: string | null) => (linked ? onOpenChange(id) : setOwnOpenId(id));
  // A linked session need not be on the loaded page (another period, filter or page): it is
  // looked up by id, through the same list and the same visibility.
  const linkedRun = useLinkedRun(linked ? openId : null, sessions, loading);
  const open = sessions.find((s) => s.id === openId) ?? linkedRun.session;
  // One this viewer cannot see, or that does not exist, shows the list without a panel, and the
  // address drops the id in place.
  useEffect(() => {
    if (linked && openId && linkedRun.missing) onOpenChange(null, { replace: true });
  }, [linked, openId, linkedRun.missing, onOpenChange]);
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
          // A new moment on the same session opens it afresh there.
          key={`${open.id}@${openAt ?? ''}`}
          session={open}
          at={openAt}
          onClose={() => setOpenId(null)}
          recording={open.recording ? <Player session={open} startAt={openAt} /> : undefined}
          onInspect={onInspect}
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
        // With a sticky header, no scroll container of its own: the header sticks to the page's
        // scroll at desktop width, and below 1280px tokens.css lets the table scroll sideways.
        <div style={stickyHeader ? undefined : { overflowX: 'auto' }}>
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col" style={th}>
                  Session
                </th>
                <th scope="col" style={th}>
                  Status
                </th>
                {!hideBuild && (
                  <th scope="col" style={th}>
                    Build
                  </th>
                )}
                <th scope="col" style={th}>
                  Device
                </th>
                <th scope="col" style={th}>
                  Started
                </th>
                <th scope="col" className="num" style={th}>
                  Length
                </th>
                <th scope="col" style={th}>
                  Tags
                </th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr
                  key={s.id}
                  style={openId === s.id ? { background: 'var(--surface-inset)' } : undefined}
                >
                  <td style={{ maxWidth: 320 }}>
                    {/* One line: a long name is cut, never the recording mark pushed under it. */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <button
                        type="button"
                        onClick={() => setOpenId(s.id)}
                        className={s.name ? 'primary' : 'primary mono'}
                        title={s.name ? `Open ${s.name}` : s.id}
                        style={{ ...linkStyle, minWidth: 0, ...truncate }}
                      >
                        {titleOf(s)}
                      </button>
                      {s.origin === 'manual' && (
                        <span
                          title="Take control on the dashboard, kept by its tester"
                          style={{ flex: 'none', fontSize: 12, color: 'var(--text-muted)' }}
                        >
                          Manual
                        </span>
                      )}
                      {s.recording && (
                        <span
                          title="Recorded"
                          aria-label="Recorded"
                          role="img"
                          style={{
                            flex: 'none',
                            display: 'inline-flex',
                            color: 'var(--text-muted)',
                          }}
                        >
                          <IconVideo size={14} />
                        </span>
                      )}
                    </div>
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
                    {manualStatus(s) === 'Running' ? (
                      <StatusBadge status="running" size="sm" />
                    ) : manualStatus(s) === 'Ended' ? (
                      // A manual session has no result: never passed or failed.
                      <Status tone="off" size="sm">
                        Ended
                      </Status>
                    ) : ['passed', 'failed', 'running'].includes(statusWord(s.status)) ? (
                      <StatusBadge status={statusWord(s.status)} size="sm" />
                    ) : (
                      <Status tone="off" size="sm">
                        <span title={s.status}>No verdict</span>
                      </Status>
                    )}
                    {s.performance === 'breached' && (
                      <div style={{ marginTop: 2 }}>
                        <Status tone="warn" size="sm">
                          <span title="Over its xenon:performanceThresholds">Over limit</span>
                        </Status>
                      </div>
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
                              ...truncate,
                              display: 'block',
                              maxWidth: BUILD_NAME_MAX,
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {s.build}
                          </button>
                        ) : (
                          <span
                            title={s.build}
                            style={{
                              ...truncate,
                              display: 'block',
                              maxWidth: BUILD_NAME_MAX,
                              color: 'var(--text-secondary)',
                            }}
                          >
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

/**
 * The summary of `filter`, refreshed (and at once when `refresh` changes); `null` asks for
 * nothing (and answers null).
 */
function useSummary(filter: RunFilter | null, refresh = 0): RunSummary | null {
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const key = JSON.stringify(filter);
  const shownKey = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    // A new filter clears the old figures; a refresh of the same one keeps them until it answers.
    if (shownKey.current !== key) setSummary(null);
    shownKey.current = key;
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
  }, [key, refresh]);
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
      <Btn variant="secondary" size="md" disabled={busy} onClick={() => run('json')}>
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
  plain,
}: {
  label: string;
  value: string;
  onClear: () => void;
  /** Words, not an identifier: not in mono. */
  plain?: boolean;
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
      <span className={plain ? undefined : 'mono'} style={{ color: 'var(--text-primary)' }}>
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

// ───────── Recent manual sessions ─────────

/**
 * The signed-in person's own take-control sessions they have not kept: listed nowhere else, and
 * deleted a grace period after they end. Nothing is shown when there are none.
 */
function RecentManual({ onKept }: { onKept: (s: RecentManualSession) => void }) {
  const [recent, setRecent] = useState<{
    sessions: RecentManualSession[];
    graceHours: number | null;
  } | null>(null);
  const [keeping, setKeeping] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Kept here: a list answer already on its way when Keep succeeded must not bring one back. */
  const keptIds = useRef(new Set<string>());

  const load = useCallback(
    () =>
      fetchRecentManualSessions()
        .then(setRecent)
        .catch(() => undefined),
    [],
  );
  useEffect(() => {
    void load();
    // Sessions end and time runs out while the page is open.
    const timer = setInterval(() => {
      setNow(Date.now());
      void load();
    }, 30_000);
    return () => clearInterval(timer);
  }, [load]);

  const unkept = recent?.sessions.filter((s) => !keptIds.current.has(s.id)) ?? [];
  if (!recent || unkept.length === 0) return null;

  const keep = async (s: RecentManualSession) => {
    setKeeping(s.id);
    setError(null);
    try {
      await keepSession(s.id);
      keptIds.current.add(s.id);
      // A new object, so the row goes at once.
      setRecent((r) => r && { ...r });
      onKept(s);
    } catch (err) {
      setError(failureWords(err, 'The session could not be kept'));
    } finally {
      setKeeping(null);
    }
  };

  return (
    <Panel
      noPad
      style={sectionStyle}
      title="Recent manual sessions"
      subtitle="Devices you took control of. Only you see these; keep one to add it to Sessions."
    >
      {error && (
        <div role="alert" style={{ padding: '8px 16px' }}>
          <FieldError>{error}</FieldError>
        </div>
      )}
      <ul className="m-0 list-none p-0">
        {unkept.map((s) => (
          <li
            key={s.id}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-4 py-2.5 last:border-b-0"
          >
            <div className="min-w-0 flex-1 basis-48">
              <div className="flex min-w-0 items-center gap-2">
                <PlatformBadge os={s.platform} size={14} />
                <span className="truncate text-sm text-ink" title={s.deviceName ?? s.udid}>
                  {s.deviceName ?? s.udid}
                </span>
                <span className="mono flex-none text-xs text-text-muted">{s.id.slice(0, 8)}</span>
              </div>
              <div className="text-xs leading-4 text-text-muted">
                {manualStatus(s) === 'Running' ? 'Running' : 'Ended'} · started{' '}
                <span title={new Date(s.startedAt).toLocaleString()}>{relTime(s.startedAt)}</span>
                {s.failureReason ? ` · ${s.failureReason}` : ''}
              </div>
            </div>
            <span className="tabnum whitespace-nowrap text-xs text-text-secondary">
              {deletedIn(s.purgeAt, now, recent.graceHours)}
            </span>
            <Btn
              variant="secondary"
              size="sm"
              disabled={keeping !== null}
              title="Keep this session in Sessions, with anything stored under it"
              onClick={() => void keep(s)}
            >
              {keeping === s.id ? 'Keeping…' : 'Keep'}
            </Btn>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

// ───────── Sessions page ─────────

export function SessionsPage({
  initialFilter,
  onOpenBuild,
  onInspect,
  openSession,
  onOpenSession,
}: {
  initialFilter?: { q?: string; build?: string };
  onOpenBuild?: (name: string) => void;
  /** The session whose evidence is open, from the address bar (`#/sessions/<id>`). */
  openSession?: string | null;
  onOpenSession?: (id: string | null, opts?: { replace?: boolean }) => void;
  /** Opens the live inspector attached to a running session, read only (ADR-0042). */
  onInspect?: (session: V1Session) => void;
}) {
  const [period, setPeriod] = useState<Period>(initialFilter?.build ? 'all' : '7d');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState(initialFilter?.q ?? '');
  const [q, setQ] = useState(initialFilter?.q ?? '');
  const [tag, setTag] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [recorded, setRecorded] = useState('');
  const [overLimit, setOverLimit] = useState(false);
  const [build, setBuild] = useState<string | null>(initialFilter?.build ?? null);
  const [origin, setOrigin] = useState<Origin>('test');
  const [message, setMessage] = useState<string | null>(null);
  /** Bumped when a manual session is kept, so the list shows it under Manual or All. */
  const [refresh, setRefresh] = useState(0);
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
    ...(recorded ? { recorded: true } : {}),
    ...(overLimit ? { overLimit: true } : {}),
    ...(build ? { build } : {}),
    ...(since ? { since } : {}),
    // Tests is the Hub's default; the totals, the list and the export all follow this.
    ...(origin !== 'test' ? { origin } : {}),
  };
  const filter: RunFilter = {
    ...(status ? { status: status as RunFilter['status'] } : {}),
    ...unfiltered,
  };
  // The status buttons count every status, so their numbers come from the summary without one.
  // A kept manual session changes the counts under Manual and All.
  const all = useSummary(unfiltered, refresh);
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
        since={since}
        periodWords={
          period === 'all' || q || tag || category || recorded || overLimit || build
            ? null
            : PERIOD_WORDS[period]
        }
        onReason={(c) => {
          setStatus('failed');
          setCategory(c);
        }}
        onOverLimit={() => setOverLimit(true)}
      />
      <PerformanceTrend filter={unfiltered} by="day" collapsible />
      <RecentManual
        onKept={(s) => {
          setRefresh((n) => n + 1);
          setMessage(
            `Kept the session on ${s.deviceName ?? s.udid}. It is listed under Origin: Manual.`,
          );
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
                    className={`tabnum text-xs ${on ? 'text-text-secondary' : 'text-text-muted'}`}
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
          <FilterPill
            label="origin"
            value={origin}
            setValue={(v) => setOrigin(v as Origin)}
            options={ORIGIN_OPTIONS}
          />
          <FilterPill
            label="recording"
            value={recorded}
            setValue={setRecorded}
            options={[
              ['', 'Any recording'],
              ['true', 'Recorded'],
            ]}
          />
          {build && <ActiveFilter label="Build" value={build} onClear={() => setBuild(null)} />}
          {tag && <ActiveFilter label="Tag" value={tag} onClear={() => setTag(null)} />}
          {overLimit && (
            <ActiveFilter
              label="Performance"
              value="Over limit"
              plain
              onClear={() => setOverLimit(false)}
            />
          )}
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
          stickyHeader
          onBuild={onOpenBuild ?? setBuild}
          onInspect={onInspect}
          openId={openSession}
          onOpenChange={onOpenSession}
          refresh={refresh}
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

const BUILD_STATUSES = ['running', 'failed', 'passed', 'other'] as const;

/** Passed, failed and running sessions of `total`, as one bar. */
function ResultBar({
  passed,
  failed,
  running,
  total,
  className = 'h-1.5 w-28',
}: {
  passed: number;
  failed: number;
  running: number;
  total: number;
  className?: string;
}) {
  const pct = (n: number) => `${total ? (n / total) * 100 : 0}%`;
  return (
    <div
      role="img"
      aria-label={`${passed} passed, ${failed} failed, ${running} running of ${total}`}
      className={`flex gap-px overflow-hidden rounded-full bg-inset ${className}`}
    >
      <span style={{ width: pct(passed), background: 'var(--state-ok)' }} />
      <span style={{ width: pct(failed), background: 'var(--state-error)' }} />
      <span
        style={{
          width: pct(running),
          background: 'color-mix(in srgb, var(--state-busy) 50%, transparent)',
        }}
      />
    </div>
  );
}

/** First session to latest activity: what the Hub knows of how long a build took. */
const spanOf = (b: BuildSummary) => Date.parse(b.lastActivityAt) - Date.parse(b.startedAt);

/** A tab strip whose tabs count what they would show, like the other pages. */
function StatusTabs({
  value,
  onChange,
  options,
  counts,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  options: [string, string][];
  counts: Record<string, number | undefined>;
  label: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="flex gap-1 overflow-x-auto border-b border-line px-3"
    >
      {options.map(([key, text]) => {
        const on = value === key;
        const n = counts[key];
        return (
          <button
            key={key || 'all'}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(key)}
            className={`relative h-11 flex-none inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ease-out ${
              on ? 'text-ink' : 'text-text-muted hover:text-ink'
            }`}
          >
            {STATUS_CHIP_TONE[key] && (
              <StatusDot color={STATE_COLOR[STATUS_CHIP_TONE[key]!]} size={6} />
            )}
            {text}
            {n !== undefined && (
              <span className={`tabnum text-xs ${on ? 'text-text-secondary' : 'text-text-muted'}`}>
                {n.toLocaleString()}
              </span>
            )}
            {on && <span className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-ink" />}
          </button>
        );
      })}
    </div>
  );
}

function BuildList({ onOpen }: { onOpen: (name: string) => void }) {
  const [period, setPeriod] = useState<Period>('30d');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [chip, setChip] = useState('');
  const [builds, setBuilds] = useState<BuildSummary[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // `since` is taken when the period changes, not on every render: it keys the requests.
  const [since, setSince] = useState(() => sinceOf(period));
  useEffect(() => setSince(sinceOf(period)), [period]);
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => {
    let live = true;
    setBuilds(null);
    fetchV1Builds({ q: q || undefined, since })
      .then((b) => live && (setBuilds(b), setError(null)))
      .catch((err) => live && setError(err));
    return () => {
      live = false;
    };
  }, [q, since]);
  // The overview covers the period, not the search: it is the state of the lab, not of a query.
  const overview = useSummary(since ? { since } : {});

  const counts: Record<string, number | undefined> = builds
    ? {
        '': builds.length,
        ...Object.fromEntries(
          BUILD_STATUSES.map((st) => [st, builds.filter((b) => b.status === st).length]),
        ),
      }
    : {};
  const rows = (builds ?? []).filter((b) => !chip || b.status === chip);
  const attention = (builds ?? [])
    .filter((b) => b.status === 'failed' || b.status === 'running')
    .sort(
      (a, b) =>
        Number(b.status === 'failed') - Number(a.status === 'failed') ||
        Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt),
    )
    .slice(0, 5);
  const cur = overview?.current;
  const now = cur ? rate(cur.passed, cur.failed) : null;
  const before = overview?.previous
    ? rate(overview.previous.passed, overview.previous.failed)
    : null;
  const delta = now !== null && before !== null ? now - before : null;
  const daily = overview?.daily ?? null;
  const periodWords = period === 'all' ? null : PERIOD_WORDS[period];

  return (
    <Page
      title="Builds"
      subtitle={
        <>
          Sessions grouped by the <span className="mono text-[13px]">xenon:build</span> capability
        </>
      }
      right={
        <div className="flex flex-wrap items-center gap-2">
          <FilterPill
            label="period"
            value={period}
            setValue={(v) => setPeriod(v as Period)}
            options={PERIODS}
          />
          <ExportButtons filter={since ? { since } : {}} onMessage={setMessage} />
        </div>
      }
    >
      {message && (
        <div role="status" className="text-sm text-text-secondary">
          {message}
        </div>
      )}

      <section
        aria-label="Overview"
        className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] overflow-hidden rounded-card border border-line bg-raised"
        style={sectionStyle}
      >
        <div className="flex min-w-0 flex-col p-5">
          {!overview ? (
            <Skeleton height={180} />
          ) : (
            <>
              <div className="text-sm leading-5 font-medium text-text-secondary">
                Session pass rate
              </div>
              <div className="mt-2 flex flex-wrap items-baseline gap-3">
                <span className="tabnum text-[40px] leading-none font-semibold tracking-[-1.2px]">
                  {now === null ? '—' : `${now}%`}
                </span>
                {delta !== null && periodWords && (
                  <span
                    className="tabnum text-xs font-medium"
                    style={{
                      color:
                        delta === 0
                          ? 'var(--text-muted)'
                          : delta > 0
                            ? 'var(--state-ok-text)'
                            : 'var(--state-error-text)',
                    }}
                  >
                    {delta === 0
                      ? `No change on the ${periodWords} before`
                      : `${delta > 0 ? '+' : '−'}${Math.abs(delta)} points on the ${periodWords} before`}
                  </span>
                )}
              </div>
              <div className="mt-1 text-xs leading-4 text-text-muted">
                {cur && cur.passed + cur.failed > 0
                  ? `${cur.passed.toLocaleString()} of ${(cur.passed + cur.failed).toLocaleString()} finished sessions passed`
                  : 'No finished sessions'}
              </div>

              {daily && daily.length > 0 ? (
                <div className="mt-5">
                  <DayChart daily={padDays(daily, since, Date.now())} />
                </div>
              ) : (
                <p className="m-0 mt-5 text-sm text-text-muted">
                  Pick a period to see sessions day by day.
                </p>
              )}

              <dl className="m-0 mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-line pt-4 sm:grid-cols-4">
                {(
                  [
                    ['Builds', builds ? builds.length.toLocaleString() : '—'],
                    ['Sessions', cur ? cur.total.toLocaleString() : '—'],
                    [
                      'Median session',
                      cur?.medianDurationMs != null ? formatDur(cur.medianDurationMs) : '—',
                    ],
                    ['Running now', overview ? overview.runningNow.toLocaleString() : '—'],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="min-w-0">
                    <dt className="truncate text-xs text-text-muted">{label}</dt>
                    <dd className="tabnum m-0 mt-0.5 text-[17px] font-semibold">{value}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}
        </div>

        <div className="flex min-w-0 flex-col border-t border-line bg-canvas lg:border-l lg:border-t-0">
          <div className="flex items-center justify-between px-5 pb-2 pt-5">
            <h2 className="m-0 text-sm font-semibold text-ink">Needs attention</h2>
            <span className="tabnum text-xs text-text-muted">
              {attention.length} {attention.length === 1 ? 'build' : 'builds'}
            </span>
          </div>
          {attention.length === 0 ? (
            <p className="m-0 px-5 pb-5 text-sm text-text-muted">
              {builds ? 'No build is failing or running.' : 'Reading builds…'}
            </p>
          ) : (
            <ul className="m-0 list-none p-0 px-2 pb-3">
              {attention.map((b) => (
                <li key={buildKey(b)}>
                  <button
                    type="button"
                    onClick={() => onOpen(b.name)}
                    className="group flex w-full items-start gap-3 rounded-control px-3 py-2.5 text-left transition-colors duration-150 ease-out hover:bg-raised"
                  >
                    <span className="mt-1.5 flex-none">
                      <StatusDot color={STATE_COLOR[BUILD_TONE[b.status].tone]} size={8} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-ink" title={b.name}>
                        {b.name}
                      </span>
                      <span
                        className="block truncate text-xs leading-4"
                        style={{
                          color:
                            b.status === 'failed' ? 'var(--state-error-text)' : 'var(--text-muted)',
                        }}
                      >
                        {b.status === 'failed'
                          ? b.tests && b.tests.total > 0
                            ? `${b.tests.failed} failed of ${b.tests.total} tests`
                            : `${b.failed} failed of ${b.total} sessions`
                          : `${b.running} of ${b.total} sessions running · started ${relTime(Date.parse(b.startedAt))}`}
                      </span>
                    </span>
                    <span className="mt-0.5 flex-none text-text-faint transition-colors duration-150 ease-out group-hover:text-text-secondary">
                      <IconChevRight size={16} />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <Panel noPad style={sectionStyle}>
        <StatusTabs
          label="Status"
          value={chip}
          onChange={setChip}
          options={[
            ['', 'All builds'],
            ['running', 'Running'],
            ['failed', 'Failed'],
            ['passed', 'Passed'],
            ['other', 'No verdict'],
          ]}
          counts={counts}
        />
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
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
          <div aria-busy="true" className="flex flex-col gap-3 p-4">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {builds && rows.length === 0 && (
          <EmptyState
            icon={IconBuilds}
            title={builds.length === 0 ? 'No builds' : 'No builds match'}
            note={
              builds.length === 0
                ? "A session joins a build when it sets the capability xenon:build (or the plugin's xe:build). Change the period to see older builds."
                : 'Try another status, widen the period, or clear the search.'
            }
          />
        )}
        {rows.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Build</th>
                  <th scope="col">Status</th>
                  <th scope="col">Results</th>
                  <th scope="col" className="num">
                    Pass rate
                  </th>
                  <th scope="col" className="num">
                    Duration
                  </th>
                  <th scope="col">Last activity</th>
                  <th scope="col">
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((b) => {
                  const r = rate(b.passed, b.failed);
                  return (
                    <tr
                      key={buildKey(b)}
                      onClick={() => onOpen(b.name)}
                      style={{ cursor: 'pointer' }}
                    >
                      <td>
                        <button
                          type="button"
                          className="primary"
                          title={b.name}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpen(b.name);
                          }}
                          style={{
                            ...truncate,
                            display: 'block',
                            maxWidth: 280,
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
                        <div className="text-xs leading-4 text-text-muted">
                          Started {relTime(Date.parse(b.startedAt))}
                        </div>
                      </td>
                      <td>
                        <Status tone={BUILD_TONE[b.status].tone} size="sm">
                          {BUILD_TONE[b.status].label}
                        </Status>
                      </td>
                      <td>
                        <div className="flex items-center gap-3">
                          <ResultBar {...b} />
                          <span className="tabnum whitespace-nowrap text-xs text-text-muted">
                            <span className="text-text-secondary">{b.passed}</span>/{b.total}
                            {b.failed > 0 && (
                              <span className="ml-1.5" style={{ color: 'var(--state-error-text)' }}>
                                {b.failed} failed
                              </span>
                            )}
                          </span>
                        </div>
                      </td>
                      <td
                        className="num tabnum"
                        style={
                          r !== null && r < 90 ? { color: 'var(--state-error-text)' } : undefined
                        }
                      >
                        {r === null ? '—' : `${r}%`}
                      </td>
                      <td
                        className="num tabnum"
                        title="From the first session's start to the latest activity"
                      >
                        {formatDur(Math.max(0, spanOf(b)))}
                      </td>
                      <td className="tabnum" title={new Date(b.lastActivityAt).toLocaleString()}>
                        {relTime(Date.parse(b.lastActivityAt))}
                      </td>
                      <td>
                        <IconChevRight size={16} style={{ color: 'var(--text-faint)' }} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {builds && builds.length > 0 && (
          <div className="border-t border-line px-4 py-2.5 text-xs leading-4 text-text-muted">
            Showing <span className="font-medium text-text-secondary">{rows.length}</span> of{' '}
            {builds.length} builds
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
  const [category, setCategory] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [copying, setCopying] = useState(false);
  // The session whose evidence is open, and the moment to open it at (a test's start, from the
  // Tests list); a row of the sessions table opens it plainly.
  const [open, setOpen] = useState<{ id: string; at: string | null } | null>(null);
  const onOpenChange = useCallback(
    (id: string | null) => setOpen(id ? { id, at: null } : null),
    [],
  );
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
    ...(category ? { category } : {}),
    ...(q ? { q } : {}),
  };
  const filter: RunFilter = {
    ...(status ? { status: status as RunFilter['status'] } : {}),
    ...unfiltered,
  };
  // The status tabs count every status of what the device and search leave in.
  const all = useSummary(unfiltered);
  // The reasons are of the whole build, whichever device or reason is chosen.
  const whole = useSummary({ build: name });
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
          device || q || tag || category
            ? 'No failed sessions match.'
            : 'No failed sessions in this build.',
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

  const card = build ? resultCard(build) : null;
  const reasons = whole?.failureCategories ?? [];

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
            } · ${
              build.status === 'running'
                ? `${formatDur(Math.max(0, spanOf(build)))} so far`
                : `took ${formatDur(Math.max(0, spanOf(build)))}`
            }`
          : undefined
      }
      right={
        <div className="flex flex-wrap items-center gap-2">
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
      }
    >
      <div>
        <Btn variant="secondary" size="sm" onClick={onBack}>
          ← All builds
        </Btn>
      </div>
      {error && <FieldError>{error.message}</FieldError>}
      {message && (
        <div role="status" className="text-sm text-text-secondary">
          {message}
        </div>
      )}

      {build && <BuildSource info={build.info} tests={build.tests} />}

      {build && (
        <section
          aria-label="Progress"
          className="rounded-card border border-line bg-raised p-5"
          style={sectionStyle}
        >
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4">
            <div>
              <div className="text-sm leading-5 font-medium text-text-secondary">
                {build.running > 0 ? 'Progress' : 'Result'}
              </div>
              <div className="mt-1.5 flex items-baseline gap-2">
                <span className="tabnum text-[34px] leading-none font-semibold tracking-[-1px]">
                  {card!.done}
                </span>
                <span className="tabnum text-[15px] text-text-muted">{card!.of}</span>
              </div>
              {card!.sessions && (
                <div className="tabnum mt-2 text-xs text-text-muted">{card!.sessions}</div>
              )}
            </div>
            <dl className="m-0 flex flex-wrap gap-x-8 gap-y-3">
              {card!.counts.map(({ label, value }) => (
                <div key={label}>
                  <dt className="flex items-center gap-1.5 text-xs text-text-muted">
                    <StatusDot color={RESULT_COLOR[label]} size={8} />
                    {label}
                  </dt>
                  <dd
                    className="tabnum m-0 mt-0.5 text-xl font-semibold"
                    style={
                      label === 'Failed' && value > 0
                        ? { color: 'var(--state-error-text)' }
                        : undefined
                    }
                  >
                    {value}
                  </dd>
                </div>
              ))}
              {(build.overLimit ?? 0) > 0 && (
                <div>
                  <dt className="flex items-center gap-1.5 text-xs text-text-muted">
                    <StatusDot color="var(--state-warn)" size={8} />
                    Over limit
                  </dt>
                  <dd className="tabnum m-0 mt-0.5 text-xl font-semibold">{build.overLimit}</dd>
                </div>
              )}
              <div className="border-l border-line pl-8">
                <dt className="text-xs text-text-muted">Pass rate</dt>
                <dd className="tabnum m-0 mt-0.5 text-xl font-semibold">
                  {card!.rate === null ? '—' : `${card!.rate}%`}
                </dd>
              </div>
            </dl>
          </div>
          <ResultBar {...card!.bar} className="mt-5 h-2.5 w-full" />
        </section>
      )}

      {/* Only a build with test results (an older Hub sends no `tests`) asks for its tests. */}
      {build?.tests ? (
        <TestsPanel build={name} onOpenSession={(id, at) => setOpen({ id, at })} />
      ) : null}

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <Panel noPad style={{ ...sectionStyle, minWidth: 0 }}>
          <StatusTabs
            label="Status"
            value={status}
            onChange={setStatus}
            options={STATUS_OPTIONS.map(([key, label]) => [
              key,
              key === '' ? 'All sessions' : label,
            ])}
            counts={statusCounts}
          />
          <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
            <Input
              icon={<IconSearch size={14} />}
              placeholder="Search name, device, failure"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ flex: '1 1 140px', minWidth: 120, maxWidth: 320 }}
            />
            {device && (
              <ActiveFilter
                label="Device"
                value={devices.find((d) => d.udid === device)?.name ?? device}
                onClear={() => setDevice('')}
              />
            )}
            {category && (
              <ActiveFilter
                label="Failure"
                value={sentence(category)}
                onClear={() => setCategory(null)}
              />
            )}
            {tag && <ActiveFilter label="Tag" value={tag} onClear={() => setTag(null)} />}
          </div>
          <SessionTable
            filter={filter}
            onTag={setTag}
            hideBuild
            openId={open?.id ?? null}
            openAt={open?.at ?? null}
            onOpenChange={onOpenChange}
            empty={<EmptyState icon={IconSessions} title="No sessions match" compact />}
          />
        </Panel>

        <aside className="flex min-w-0 flex-col gap-6">
          {devices.length > 0 && (
            <section
              aria-label="Devices"
              className="rounded-card border border-line bg-raised"
              style={sectionStyle}
            >
              <div className="flex items-baseline justify-between px-4 pb-1 pt-4">
                <h2 className="m-0 text-sm font-semibold text-ink">Devices</h2>
                <span className="text-xs text-text-muted">Select to filter</span>
              </div>
              <ul className="m-0 list-none p-2">
                {devices.map((d) => {
                  const on = device === d.udid;
                  return (
                    <li key={d.udid}>
                      <button
                        type="button"
                        aria-pressed={on}
                        onClick={() => setDevice(on ? '' : d.udid)}
                        className={`flex w-full items-center gap-3 rounded-control px-2.5 py-2.5 text-left transition-colors duration-150 ease-out ${
                          on ? 'bg-brand-soft' : 'hover:bg-inset'
                        }`}
                      >
                        <span
                          className={`relative grid h-8 w-8 flex-none place-items-center rounded-control border ${
                            on
                              ? 'border-brand/30 bg-raised text-brand-ink'
                              : 'border-line bg-inset text-text-secondary'
                          }`}
                        >
                          <PlatformBadge os={d.platform === 'ios' ? 'ios' : 'android'} size={14} />
                          <span
                            aria-hidden="true"
                            className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-raised"
                            style={{ background: STATE_COLOR[deviceTone(d)] }}
                          />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span className="truncate text-[13px] font-medium text-ink">
                              {d.name}
                            </span>
                            <span
                              className="tabnum flex-none text-xs text-text-muted"
                              style={
                                d.failed > 0 ? { color: 'var(--state-error-text)' } : undefined
                              }
                            >
                              {d.failed > 0
                                ? `${d.failed} failed`
                                : d.running > 0
                                  ? `${d.running} running`
                                  : 'All passed'}
                            </span>
                          </span>
                          <ResultBar {...d} className="mt-1.5 h-1 w-full" />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {reasons.length > 0 && (
            <section
              aria-label="Failure reasons"
              className="rounded-card border border-line bg-raised p-4"
              style={sectionStyle}
            >
              <h2 className="m-0 text-sm font-semibold text-ink">Why sessions failed</h2>
              <ul className="m-0 mt-3 flex list-none flex-col gap-2 p-0">
                {reasons.map((c) => {
                  const on = category === c.category;
                  return (
                    <li key={c.category}>
                      <button
                        type="button"
                        aria-pressed={on}
                        onClick={() => {
                          setCategory(on ? null : c.category);
                          setStatus('failed');
                        }}
                        className="w-full rounded-control border px-3 py-2.5 text-left transition-colors duration-150 ease-out hover:bg-inset"
                        style={{
                          borderColor: on
                            ? 'var(--state-error)'
                            : 'color-mix(in srgb, var(--state-error) 20%, var(--line))',
                        }}
                      >
                        <span className="flex items-center justify-between gap-2">
                          <span className="truncate text-[13px] font-medium text-ink">
                            {sentence(c.category)}
                          </span>
                          <span className="tabnum text-xs text-text-muted">
                            {c.count} {c.count === 1 ? 'session' : 'sessions'}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </aside>
      </div>
      {/* This build beside the builds before it (PERF-012). */}
      <PerformanceTrend filter={{}} by="build" highlight={name} />
    </Page>
  );
}
