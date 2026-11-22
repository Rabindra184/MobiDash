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
}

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

export const SessionsScreen = ({ onOpenSession }: SessionsScreenProps) => {
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [q, setQ] = useState<string>('');

  const { data: sessions, loading, error, refetch } = useResource(fetchSessions);

  const filtered = useMemo(
    () =>
      sessions.filter((s) => {
        if (statusFilter !== 'all' && s.status !== statusFilter) return false;
        if (platformFilter !== 'all' && s.device_platform !== platformFilter) return false;
        if (
          q &&
          !`${s.title} ${s.build_name ?? ''} ${s.device_name}`
            .toLowerCase()
            .includes(q.toLowerCase())
        )
          return false;
        return true;
      }),
    [sessions, statusFilter, platformFilter, q],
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
        <FilterPill label="build" value="all" options={[['all', 'All builds']]} />
        <FilterPill
          label="range"
          value="24h"
          options={[
            ['24h', 'Last 24h'],
            ['1h', 'Last 1h'],
            ['7d', 'Last 7d'],
          ]}
        />

        <div className="ml-auto flex gap-2 items-center">
          <span className="text-sm text-text-muted tabnum">
            {filtered.length} of {sessions.length}
          </span>
          <Btn variant="outline" size="sm" icon={<IconDownload size={16} />}>
            Export
          </Btn>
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
                <Btn
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setStatusFilter('all');
                    setPlatformFilter('all');
                    setQ('');
                  }}
                >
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
}

export const FilterPill = ({ label, value, setValue, options }: FilterPillProps) => {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o[0] === value) || options[0];
  return (
    <div style={{ position: 'relative' }}>
      <button
        onClick={() => setOpen(!open)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 32,
          padding: '0 10px',
          borderRadius: 6,
          background:
            value === 'all' || value === '24h' ? 'var(--surface-raised)' : 'var(--surface-inset)',
          border: `1px solid ${value !== 'all' && value !== '24h' ? 'var(--line-strong)' : 'var(--line)'}`,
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
      {open && setValue && (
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
