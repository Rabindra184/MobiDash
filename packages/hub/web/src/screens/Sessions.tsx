// Sessions list screen with filters, sortable columns, and search.

import { useState, useMemo } from 'react';

import {
  StatusBadge,
  Tag,
  Btn,
  Input,
  Platform,
  EmptyState,
  ErrorBanner,
  LoadingBar,
  IconSearch,
  IconChevDown,
  IconChevRight,
  IconDownload,
  IconHeal,
  IconBolt,
} from '../primitives';
import { fetchSessions, useResource } from '../api';
import { FEATURED_SESSION } from '../mockdata';
import type { Session } from '../types';
import { formatDur, relTime } from '../format';

void Tag;

interface SessionsScreenProps {
  onOpenSession: (session: Session) => void;
}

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
    <div className="flex-1 flex flex-col min-h-0 p-6 space-y-4">
      <div className="bg-card border border-border-subtle rounded-xl p-4 flex items-center gap-3 flex-wrap">
        <Input
          placeholder="Filter sessions…"
          icon={<IconSearch size={12} style={{ color: 'var(--fg-3)' }} />}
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
          <span className="text-xs text-text-muted tabnum">
            {filtered.length} of {sessions.length}
          </span>
          <Btn variant="outline" size="sm" icon={<IconDownload size={11} />}>
            Export
          </Btn>
        </div>
      </div>

      <LoadingBar active={loading} />
      {error && <ErrorBanner error={error} onRetry={refetch} />}

      <div className="bg-card border border-border-subtle rounded-xl flex-1 min-h-0 overflow-auto">
        {!loading && filtered.length === 0 ? (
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
          <table
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              fontSize: 11.5,
            }}
          >
            <thead>
              <tr
                style={{
                  position: 'sticky',
                  top: 0,
                  zIndex: 1,
                  background: 'var(--bg-0)',
                  borderBottom: '1px solid var(--line-2)',
                }}
              >
                {[
                  'Status',
                  'Session',
                  'Build',
                  'Device',
                  'Duration',
                  'Heals',
                  'Failure',
                  'Started',
                ].map((h, i) => (
                  <th
                    key={h}
                    style={{
                      textAlign: 'left',
                      padding: '8px 12px',
                      fontSize: 10,
                      color: 'var(--fg-3)',
                      textTransform: 'uppercase',
                      letterSpacing: '.08em',
                      fontWeight: 500,
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        cursor: 'pointer',
                      }}
                    >
                      {h}
                      {i === 7 && <IconChevDown size={10} />}
                    </span>
                  </th>
                ))}
                <th style={{ width: 36 }} />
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
                    style={{
                      borderBottom: '1px solid var(--line-1)',
                      cursor: 'pointer',
                      background: featured ? 'var(--acc-900)22' : 'transparent',
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-3)')}
                    onMouseLeave={(e) =>
                      (e.currentTarget.style.background = featured
                        ? 'var(--acc-900)22'
                        : 'transparent')
                    }
                  >
                    <td style={{ padding: '6px 12px' }}>
                      <StatusBadge status={s.status} size="sm" />
                    </td>
                    <td style={{ padding: '6px 12px', maxWidth: 320 }}>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <span style={{ color: 'var(--fg-0)', fontFamily: 'var(--font-mono)' }}>
                          {s.title}
                        </span>
                        {s.healing_count > 0 && (
                          <span
                            title={`${s.healing_count} healing events`}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 3,
                              fontSize: 10,
                              padding: '1px 4px',
                              borderRadius: 2,
                              background: 'var(--heal-bg)',
                              color: 'var(--heal)',
                              border: '1px solid var(--heal)33',
                            }}
                          >
                            <IconHeal size={9} /> {s.healing_count}
                          </span>
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: 10,
                          color: 'var(--fg-3)',
                          fontFamily: 'var(--font-mono)',
                        }}
                      >
                        sess_{s.id.slice(5, 17)}
                      </div>
                    </td>
                    <td style={{ padding: '6px 12px', color: 'var(--fg-1)' }}>
                      {s.build_name ?? '—'}
                    </td>
                    <td style={{ padding: '6px 12px' }}>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <Platform os={s.device_platform} size={11} />
                        <span style={{ color: 'var(--fg-0)' }}>{s.device_name}</span>
                        <span style={{ color: 'var(--fg-3)' }}>·</span>
                        <span style={{ color: 'var(--fg-2)' }}>{s.device_version}</span>
                      </div>
                    </td>
                    <td className="tabnum" style={{ padding: '6px 12px', color: 'var(--fg-1)' }}>
                      {formatDur(s.duration_ms)}
                    </td>
                    <td
                      className="tabnum"
                      style={{
                        padding: '6px 12px',
                        color: s.healing_count > 0 ? 'var(--heal)' : 'var(--fg-3)',
                      }}
                    >
                      {s.healing_count || '—'}
                    </td>
                    <td style={{ padding: '6px 12px', color: 'var(--fail)', fontSize: 10.5 }}>
                      {s.failure_category || <span style={{ color: 'var(--fg-3)' }}>—</span>}
                    </td>
                    <td className="tabnum" style={{ padding: '6px 12px', color: 'var(--fg-2)' }}>
                      {relTime(s.started_at)}
                    </td>
                    <td style={{ padding: '6px 8px', color: 'var(--fg-3)' }}>
                      <IconChevRight size={13} />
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
          height: 26,
          padding: '0 10px',
          borderRadius: 4,
          background: value === 'all' || value === '24h' ? 'var(--bg-2-solid)' : 'var(--bg-3)',
          border: `1px solid ${value !== 'all' && value !== '24h' ? 'var(--acc-600)44' : 'var(--line-1)'}`,
          color: 'var(--fg-1)',
          fontSize: 11,
        }}
      >
        <span
          style={{
            color: 'var(--fg-3)',
            textTransform: 'uppercase',
            letterSpacing: '.06em',
            fontSize: 10,
          }}
        >
          {label}
        </span>
        <span style={{ color: 'var(--fg-0)' }}>{current?.[1]}</span>
        <IconChevDown size={10} style={{ color: 'var(--fg-3)' }} />
      </button>
      {open && setValue && (
        <div
          onMouseLeave={() => setOpen(false)}
          style={{
            position: 'absolute',
            top: '100%',
            left: 0,
            marginTop: 4,
            background: 'var(--bg-1)',
            border: '1px solid var(--line-2)',
            borderRadius: 5,
            padding: 4,
            minWidth: 160,
            zIndex: 10,
            boxShadow: 'var(--shadow-2)',
          }}
        >
          {options.map(([k, lbl]) => (
            <button
              key={k}
              onClick={() => {
                setValue(k);
                setOpen(false);
              }}
              style={{
                display: 'block',
                width: '100%',
                textAlign: 'left',
                padding: '5px 8px',
                fontSize: 11,
                borderRadius: 3,
                color: value === k ? 'var(--acc-400)' : 'var(--fg-1)',
                background: value === k ? 'var(--acc-900)55' : 'transparent',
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
