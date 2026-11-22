// Sessions list screen with filters, sortable columns, and search.

import { useState, useMemo } from 'react';
import type { CSSProperties, ReactNode } from 'react';

import {
  Status,
  StatusBadge,
  Btn,
  Input,
  Platform,
  EmptyState,
  ErrorBanner,
  Skeleton,
  IconSearch,
  IconChevDown,
  IconChevRight,
  IconDownload,
  IconBolt,
} from '../primitives';
import { fetchSessions, useResource } from '../api';
import { FEATURED_SESSION } from '../mockdata';
import type { Session } from '../types';
import { formatDur, relTime } from '../format';

/**
 * The page title (24/32, 600) for screens whose body is a bounded, inner-scrolling list, where
 * Account's scrolling `Page` wrapper does not fit.
 */
export const PageTitle = ({ children }: { children: ReactNode }) => (
  <h1
    style={{
      margin: 0,
      flex: 'none',
      fontSize: 24,
      lineHeight: '32px',
      fontWeight: 600,
      letterSpacing: '-0.96px',
      color: 'var(--text-primary)',
    }}
  >
    {children}
  </h1>
);

/** A sticky header cell needs its own surface, or rows scroll visibly beneath it. */
export const stickyTh: CSSProperties = {
  position: 'sticky',
  top: 0,
  zIndex: 1,
  background: 'var(--surface-raised)',
  // Collapsed borders scroll away with a sticky cell, so the header rule is drawn inside it.
  borderBottom: 0,
  boxShadow: 'inset 0 -1px 0 var(--line)',
};

interface SessionsScreenProps {
  onOpenSession: (session: Session) => void;
  /** Seeds the search box and the build filter (a build id or name), e.g. from a build row. */
  initialFilter?: { q?: string; build?: string };
}

const RANGE_MS: Record<string, number> = {
  '1h': 3600_000,
  '24h': 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
};

const matchesBuild = (s: Session, build: string) =>
  build === 'all' || s.build_id === build || s.build_name === build;

/** One CSV field: always quoted, inner quotes doubled, formula-leading values defused. */
export const csvCell = (v: unknown): string => {
  let t = v == null ? '' : String(v);
  if (/^[=+\-@]/.test(t)) t = `'${t}`;
  return `"${t.replace(/"/g, '""')}"`;
};

/** Saves rows as a CSV file through a Blob URL (nothing leaves the browser). */
export const downloadCsv = (filename: string, header: string[], rows: unknown[][]) => {
  const text = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
};

const COLUMNS: { label: string; num?: boolean }[] = [
  { label: 'Status' },
  { label: 'Session' },
  { label: 'Build' },
  { label: 'Device' },
  { label: 'Duration', num: true },
  { label: 'Heals', num: true },
  { label: 'Failure' },
  { label: 'Started' },
];

export const SessionsScreen = ({ onOpenSession, initialFilter }: SessionsScreenProps) => {
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [buildFilter, setBuildFilter] = useState<string>(initialFilter?.build || 'all');
  // "Any time" by default: a build opened from another screen may be older than any range.
  const [rangeFilter, setRangeFilter] = useState<string>('all');
  const [q, setQ] = useState<string>(initialFilter?.q ?? '');

  const { data: sessions, loading, error, refetch } = useResource(fetchSessions);

  const filtered = useMemo(
    () =>
      sessions.filter((s) => {
        if (statusFilter !== 'all' && s.status !== statusFilter) return false;
        if (platformFilter !== 'all' && s.device_platform !== platformFilter) return false;
        if (!matchesBuild(s, buildFilter)) return false;
        if (rangeFilter !== 'all' && s.started_at < Date.now() - RANGE_MS[rangeFilter])
          return false;
        if (
          q &&
          !`${s.title} ${s.build_name ?? ''} ${s.device_name} ${s.failure_category ?? ''}`
            .toLowerCase()
            .includes(q.toLowerCase())
        )
          return false;
        return true;
      }),
    [sessions, statusFilter, platformFilter, buildFilter, rangeFilter, q],
  );

  const buildOptions = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const s of sessions) {
      if (s.build_id) byKey.set(s.build_id, s.build_name ?? s.build_id);
      else if (s.build_name) byKey.set(s.build_name, s.build_name);
    }
    // A seeded build stays visible as the current value even before (or without) matching rows.
    if (buildFilter !== 'all' && !byKey.has(buildFilter)) {
      const named = sessions.find((s) => matchesBuild(s, buildFilter));
      byKey.set(buildFilter, named?.build_name ?? buildFilter);
    }
    const opts: FilterPillOption[] = [...byKey.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    return [['all', 'All builds'] as FilterPillOption, ...opts];
  }, [sessions, buildFilter]);

  const clearFilters = () => {
    setStatusFilter('all');
    setPlatformFilter('all');
    setBuildFilter('all');
    setRangeFilter('all');
    setQ('');
  };

  const exportCsv = () =>
    downloadCsv(
      `xenon-sessions-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`,
      [
        'Status',
        'Session',
        'Session ID',
        'Build',
        'Device',
        'Platform',
        'OS version',
        'Duration (s)',
        'Heals',
        'Failure',
        'Started',
      ],
      filtered.map((s) => [
        s.status,
        s.title,
        s.id,
        s.build_name ?? '',
        s.device_name,
        s.device_platform,
        s.device_version,
        Math.floor(s.duration_ms / 1000),
        s.healing_count,
        s.failure_category ?? '',
        new Date(s.started_at).toISOString(),
      ]),
    );

  const counts = useMemo(
    () => ({
      all: sessions.length,
      running: sessions.filter((s) => s.status === 'running').length,
      success: sessions.filter((s) => s.status === 'success').length,
      failed: sessions.filter((s) => s.status === 'failed').length,
      pending: sessions.filter((s) => s.status === 'pending').length,
    }),
    [sessions],
  );

  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
      <PageTitle>Sessions</PageTitle>
      <div className="flex items-center gap-2 flex-wrap flex-none">
        <Input
          placeholder="Filter sessions…"
          icon={<IconSearch size={16} style={{ color: 'var(--text-muted)' }} />}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ width: 260 }}
        />

        <FilterPill
          label="status"
          value={statusFilter}
          setValue={setStatusFilter}
          options={[
            ['all', `All · ${counts.all}`],
            ['running', `Running · ${counts.running}`],
            ['success', `Success · ${counts.success}`],
            ['failed', `Failed · ${counts.failed}`],
            ['pending', `Pending · ${counts.pending}`],
          ]}
        />
        <FilterPill
          label="platform"
          value={platformFilter}
          setValue={setPlatformFilter}
          options={[
            ['all', 'All'],
            ['android', 'Android'],
            ['ios', 'iOS'],
          ]}
        />
        <FilterPill
          label="build"
          value={buildFilter}
          setValue={setBuildFilter}
          options={buildOptions}
        />
        <FilterPill
          label="range"
          value={rangeFilter}
          setValue={setRangeFilter}
          options={[
            ['all', 'Any time'],
            ['1h', 'Last 1h'],
            ['24h', 'Last 24h'],
            ['7d', 'Last 7d'],
          ]}
        />

        <div className="ml-auto flex gap-2 items-center">
          <span className="text-sm text-text-muted tabnum">
            {filtered.length} of {sessions.length}
          </span>
          {/* A disabled Btn takes no pointer events, so the reason sits on the wrapper. */}
          <span title={filtered.length === 0 ? 'Nothing to export: no sessions match' : undefined}>
            <Btn
              variant="outline"
              size="sm"
              icon={<IconDownload size={16} />}
              onClick={exportCsv}
              disabled={filtered.length === 0}
              title={`Download the ${filtered.length} sessions shown as CSV`}
            >
              Export
            </Btn>
          </span>
        </div>
      </div>

      {error && <ErrorBanner error={error} onRetry={refetch} />}

      <div className="bg-raised border border-line rounded-card flex-1 min-h-0 overflow-auto">
        {loading && sessions.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading sessions"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
          >
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        ) : !loading && filtered.length === 0 ? (
          <EmptyState
            icon={IconBolt}
            title={sessions.length === 0 ? 'No sessions yet' : 'No sessions match this filter'}
            note={
              sessions.length === 0
                ? 'Launch an Appium test (or use the Hub session API) — it will appear here.'
                : 'Try clearing filters or adjusting the search.'
            }
            action={
              sessions.length > 0 && (
                <Btn variant="outline" size="sm" onClick={clearFilters}>
                  Clear filters
                </Btn>
              )
            }
          />
        ) : (
          <table className="ds-table">
            <thead>
              <tr>
                {COLUMNS.map((c, i) => (
                  <th
                    key={c.label}
                    scope="col"
                    className={c.num ? 'num' : undefined}
                    style={stickyTh}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {c.label}
                      {i === 7 && <IconChevDown size={14} />}
                    </span>
                  </th>
                ))}
                <th scope="col" style={{ ...stickyTh, width: 36 }}>
                  <span className="sr-only">Open</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((s) => {
                const featured = FEATURED_SESSION && s.id === FEATURED_SESSION.id;
                return (
                  <tr
                    key={s.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`Open session ${s.title}`}
                    onClick={() => onOpenSession(s)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpenSession(s);
                      }
                    }}
                    className={featured ? 'bg-inset cursor-pointer' : 'cursor-pointer'}
                  >
                    <td>
                      <StatusBadge status={s.status} size="sm" />
                    </td>
                    <td style={{ maxWidth: 320 }}>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
                        <span className="primary" style={{ color: 'var(--text-primary)' }}>
                          {s.title}
                        </span>
                        {s.healing_count > 0 && (
                          <span title={`${s.healing_count} healing events`}>
                            <Status tone="held" size="sm">
                              {s.healing_count} healed
                            </Status>
                          </span>
                        )}
                      </div>
                      <div
                        className="mono"
                        style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}
                      >
                        sess_{s.id.slice(5, 17)}
                      </div>
                    </td>
                    <td>{s.build_name ?? '—'}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <Platform os={s.device_platform} size={14} />
                        <span style={{ color: 'var(--text-primary)' }}>{s.device_name}</span>
                        <span style={{ color: 'var(--text-faint)' }}>·</span>
                        <span>{s.device_version}</span>
                      </div>
                    </td>
                    <td className="num">{formatDur(s.duration_ms)}</td>
                    <td className="num">{s.healing_count || '—'}</td>
                    <td>{s.failure_category || '—'}</td>
                    <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
                      {relTime(s.started_at)}
                    </td>
                    <td style={{ color: 'var(--text-muted)', paddingLeft: 8, paddingRight: 8 }}>
                      <IconChevRight size={16} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

export type FilterPillOption = [string, string];

export interface FilterPillProps {
  label: string;
  value: string;
  setValue?: (v: string) => void;
  options: FilterPillOption[];
  disabled?: boolean;
  /** Tooltip; with `disabled`, say why the filter is unavailable. */
  title?: string;
}

export const FilterPill = ({
  label,
  value,
  setValue,
  options,
  disabled,
  title,
}: FilterPillProps) => {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o[0] === value) || options[0];
  // The first option is the unfiltered one; anything else is drawn as an active filter.
  const neutral = value === options[0]?.[0];
  return (
    <div style={{ position: 'relative' }} title={title}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        disabled={disabled}
        style={{
          opacity: disabled ? 0.4 : undefined,
          cursor: disabled ? 'not-allowed' : undefined,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 32,
          padding: '0 10px',
          borderRadius: 6,
          background: neutral ? 'var(--surface-raised)' : 'var(--surface-inset)',
          border: `1px solid ${neutral ? 'var(--line)' : 'var(--line-strong)'}`,
          color: 'var(--text-secondary)',
          fontSize: 14,
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span style={{ color: 'var(--text-muted)' }}>
          {label.charAt(0).toUpperCase() + label.slice(1)}
        </span>
        <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{current?.[1]}</span>
        <IconChevDown size={14} style={{ color: 'var(--text-muted)' }} />
      </button>
      {open && setValue && !disabled && (
        <div
          role="listbox"
          onMouseLeave={() => setOpen(false)}
          style={{
            position: 'absolute',
            top: '100%',
            left: 0,
            marginTop: 4,
            background: 'var(--surface-raised)',
            border: '1px solid var(--line-menu)',
            borderRadius: 12,
            padding: 4,
            minWidth: 180,
            zIndex: 10,
            boxShadow: 'var(--shadow-menu)',
          }}
        >
          {options.map(([k, lbl]) => (
            <button
              key={k}
              onClick={() => {
                setValue(k);
                setOpen(false);
              }}
              aria-selected={value === k}
              role="option"
              style={{
                display: 'block',
                width: '100%',
                textAlign: 'left',
                padding: '6px 8px',
                fontSize: 14,
                borderRadius: 6,
                color: value === k ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: value === k ? 500 : 400,
                background: value === k ? 'var(--surface-inset)' : 'transparent',
              }}
            >
              {lbl}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
