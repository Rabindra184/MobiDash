import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Btn,
  Platform as PlatformBadge,
  IconReserve,
  IconPlus,
  IconSearch,
  Input,
  LoadError,
  EmptyState,
  Field,
  FieldError,
  Panel,
  Skeleton,
  STATE_COLOR,
  StatusDot,
  controlStyle,
  Dialog,
} from '../primitives';
import { Page, sectionStyle } from './Account';
import { useMe } from '../LoginGate';
import {
  fetchDevices,
  fetchReservations,
  reserveDevice,
  releaseReservation,
  useResource,
} from '../api';
import type { ApiError } from '../api';
import type { DashboardDevice, Reservation } from '../types';

function formatRemaining(ms: number): string {
  if (ms <= 0) return 'expired';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

const clock = (ms: number) =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const initialsOf = (who: string) => {
  const name = who.includes('@') ? who.split('@')[0] : who;
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  return (
    (parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] ?? '').slice(0, 2)).toUpperCase() ||
    '?'
  );
};

/** The time, ticking every 30 s, so what is left on a reservation counts down on the page. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const HOUR = 3_600_000;
const SOON_MS = HOUR;
const LOW_MS = 30 * 60_000;
const muted = { color: 'var(--text-muted)' } as const;

type Row = Reservation & { left: number; pct: number };

export const ReservationsScreen = () => {
  const { data: reservations, refetch, loading, error } = useResource(fetchReservations);
  const { data: devices } = useResource(fetchDevices);
  const [dialog, setDialog] = useState<{ udid?: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [tab, setTab] = useState<'all' | 'mine' | 'soon'>('all');
  const [layout, setLayout] = useState<'table' | 'timeline'>('table');
  const [q, setQ] = useState('');
  const { me, can } = useMe();
  // Hidden without the permission; the Hub refuses it anyway.
  const canReserve = can('reservations:own');
  const now = useNow();

  const isMine = (r: Reservation) => r.reservedBy === me.email || r.reservedBy === me.actor.id;
  const all: Row[] = reservations
    .map((r) => ({
      ...r,
      left: r.reservedUntil - now,
      // How much of the hold has gone, from when it began to when it ends.
      pct: Math.min(
        100,
        Math.max(0, ((now - r.reservedAt) / Math.max(1, r.reservedUntil - r.reservedAt)) * 100),
      ),
    }))
    .sort((a, b) => a.left - b.left);
  const mine = all.filter(isMine);
  const counts = {
    all: all.length,
    mine: mine.length,
    soon: all.filter((r) => r.left < SOON_MS).length,
  };
  const rows = all.filter(
    (r) =>
      (tab === 'all' || (tab === 'mine' && isMine(r)) || (tab === 'soon' && r.left < SOON_MS)) &&
      `${r.name} ${r.reservedByName ?? ''} ${r.reservedBy} ${r.reservationReason ?? ''}`
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  const free = devices.filter((d) => d.status === 'free');
  const nextFree = all.find((r) => !isMine(r));

  // Your own, or anyone's with devices:maintain: the Hub refuses the rest.
  const mayRelease = (r: Reservation) => canReserve && (isMine(r) || can('devices:maintain'));
  const who = (r: Reservation) => r.reservedByName ?? r.reservedBy;

  /**
   * One more hour from the end of the hold. The Hub extends when its owner reserves again, from
   * now, so the length asked for is what is left plus the hour; no reason is sent, so the note
   * stays.
   */
  const extend = async (r: Row) => {
    setBusy(r.udid);
    setActionErr(null);
    try {
      await reserveDevice(r.udid, {
        reservedBy: me.email ?? me.actor.id,
        duration: Math.max(0, r.reservedUntil - Date.now()) + HOUR,
      });
      refetch();
    } catch (err: any) {
      setActionErr(err?.message ?? 'Could not extend the reservation');
    } finally {
      setBusy(null);
    }
  };

  const release = async (udid: string) => {
    setBusy(udid);
    setActionErr(null);
    try {
      await releaseReservation(udid);
      setConfirm(null);
      refetch();
    } catch (err: any) {
      setActionErr(err?.message ?? 'Release failed');
    } finally {
      setBusy(null);
    }
  };

  const deviceCell = (r: Row, size = 32) => (
    <div className="flex items-center gap-3">
      <span
        className="grid flex-none place-items-center rounded-control border border-line bg-canvas text-text-secondary"
        style={{ width: size, height: size }}
      >
        {r.platform && <PlatformBadge os={r.platform} size={14} />}
      </span>
      <span className="min-w-0">
        <span className="block truncate text-[13px] font-medium text-ink">
          {r.name}{' '}
          {r.version && (
            <span className="text-xs font-normal text-text-muted">
              {r.platform === 'ios' ? 'iOS' : 'Android'} {r.version}
            </span>
          )}
        </span>
        <span className="mono block truncate text-[11px] text-text-faint">{r.udid}</span>
      </span>
    </div>
  );

  return (
    <Page
      title="Reservations"
      subtitle="Devices held for one person. Other sessions skip them until the time ends or they are released."
      right={
        canReserve ? (
          <Btn
            variant="primary"
            size="md"
            icon={<IconPlus size={16} />}
            onClick={() => setDialog({})}
          >
            Reserve a device
          </Btn>
        ) : undefined
      }
    >
      {error && <LoadError error={error} />}
      {actionErr && <FieldError>{actionErr}</FieldError>}

      <section
        aria-label="Overview"
        className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] overflow-hidden rounded-card border border-line bg-raised"
        style={sectionStyle}
      >
        <div className="min-w-0 p-5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="m-0 text-sm font-medium text-text-secondary">Held by you</h2>
            <span className="tabnum text-xs text-text-muted">
              {mine.length} of {all.length} active{' '}
              {all.length === 1 ? 'reservation' : 'reservations'}
            </span>
          </div>
          {loading && reservations.length === 0 ? (
            <div className="mt-4">
              <Skeleton height={56} />
            </div>
          ) : mine.length === 0 ? (
            <p className="m-0 mt-4 text-sm text-text-muted">You are not holding any devices.</p>
          ) : (
            <ul className="m-0 mt-4 list-none divide-y divide-line p-0">
              {mine.map((r) => {
                const low = r.left < LOW_MS;
                return (
                  <li
                    key={r.udid}
                    className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1 basis-48">
                      {deviceCell(r, 40)}
                      {r.reservationReason && (
                        <div className="mt-1 truncate pl-[52px] text-xs text-text-muted">
                          {r.reservationReason}
                        </div>
                      )}
                    </div>
                    <div className="w-full sm:w-44">
                      <div className="flex items-baseline justify-between">
                        <span
                          className="tabnum text-xl leading-none font-semibold tracking-[-0.4px]"
                          style={low ? { color: 'var(--state-warn)' } : undefined}
                        >
                          {formatRemaining(r.left)}
                        </span>
                        <span className="tabnum text-xs text-text-muted">
                          until {clock(r.reservedUntil)}
                        </span>
                      </div>
                      <div
                        className="mt-2 h-1.5 overflow-hidden rounded-full bg-inset"
                        role="img"
                        aria-label={`${Math.round(r.pct)}% of the reservation has passed`}
                      >
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${r.pct}%`,
                            background: low ? 'var(--state-warn)' : 'var(--state-held)',
                          }}
                        />
                      </div>
                    </div>
                    {canReserve && (
                      <div className="flex gap-1.5">
                        <Btn
                          variant="secondary"
                          size="sm"
                          disabled={busy === r.udid}
                          onClick={() => void extend(r)}
                          title="Hold it one hour longer"
                        >
                          +1 hour
                        </Btn>
                        <Btn
                          variant="ghost"
                          size="sm"
                          disabled={busy === r.udid}
                          onClick={() => void release(r.udid)}
                        >
                          {busy === r.udid ? '…' : 'Release'}
                        </Btn>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex min-w-0 flex-col border-t border-line bg-canvas lg:border-l lg:border-t-0">
          <div className="flex items-baseline justify-between px-5 pb-2 pt-5">
            <h2 className="m-0 text-sm font-semibold text-ink">Free to reserve</h2>
            <span className="tabnum text-xs text-text-muted">{free.length} available now</span>
          </div>
          {free.length === 0 ? (
            <p className="m-0 px-5 pb-4 text-sm text-text-muted">No device is free right now.</p>
          ) : (
            <ul className="m-0 max-h-[220px] list-none overflow-y-auto p-0 px-2">
              {free.slice(0, 6).map((d) => (
                <li key={d.id} className="flex items-center gap-3 rounded-control px-3 py-2">
                  <span className="grid h-8 w-8 flex-none place-items-center rounded-control border border-line bg-raised text-text-secondary">
                    <PlatformBadge os={d.platform} size={14} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-ink">
                      {d.name}
                    </span>
                    <span className="block truncate text-xs leading-4 text-text-muted">
                      {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version}
                      {d.node_host ? ` · ${d.node_host.split('.')[0]}` : ''}
                    </span>
                  </span>
                  {canReserve && (
                    <Btn variant="secondary" size="sm" onClick={() => setDialog({ udid: d.udid })}>
                      Reserve
                    </Btn>
                  )}
                </li>
              ))}
            </ul>
          )}
          {nextFree && (
            <p className="m-0 mt-auto border-t border-line px-5 py-3 text-xs text-text-muted">
              Next to free up:{' '}
              <span className="font-medium text-text-secondary">{nextFree.name}</span> in{' '}
              {formatRemaining(nextFree.left)}
            </p>
          )}
        </div>
      </section>

      <Panel noPad style={{ ...sectionStyle, minWidth: 0 }}>
        <div className="flex flex-col gap-2 border-b border-line px-3 md:flex-row md:items-center md:justify-between">
          <div role="tablist" aria-label="Whose" className="flex gap-1 overflow-x-auto">
            {(
              [
                ['all', 'All reservations'],
                ['mine', 'Yours'],
                ['soon', 'Ending within the hour'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                onClick={() => setTab(k)}
                className={`relative h-11 flex-none inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ease-out ${
                  tab === k ? 'text-ink' : 'text-text-muted hover:text-ink'
                }`}
              >
                {label}
                <span
                  className={`tabnum text-xs ${tab === k ? 'text-text-secondary' : 'text-text-faint'}`}
                >
                  {counts[k]}
                </span>
                {tab === k && (
                  <span className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-ink" />
                )}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 pb-2 md:pb-0">
            <Input
              placeholder="Search device, person or reason"
              icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ flex: '1 1 160px', minWidth: 160, maxWidth: 260 }}
            />
            <div
              role="group"
              aria-label="Layout"
              className="inline-flex h-8 items-center rounded-control border border-line bg-inset p-0.5"
            >
              {(
                [
                  ['table', 'Table'],
                  ['timeline', 'Timeline'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={layout === k}
                  onClick={() => setLayout(k)}
                  className={`h-full whitespace-nowrap rounded px-2.5 text-xs font-medium transition-colors duration-150 ease-out ${
                    layout === k ? 'bg-raised text-ink' : 'text-text-secondary hover:text-ink'
                  }`}
                  style={layout === k ? { boxShadow: '0 0 0 1px var(--line)' } : undefined}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading && reservations.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading reservations"
            className="flex flex-col gap-3 p-4"
          >
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={IconReserve}
            title={all.length === 0 ? 'No active reservations' : 'Nothing reserved here'}
            note={
              canReserve
                ? 'Reserve a device to keep it for your own sessions.'
                : 'Reserved devices appear here.'
            }
          />
        ) : layout === 'timeline' ? (
          <ReservationTimeline rows={rows} now={now} isMine={isMine} />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Device</th>
                  <th scope="col">Reserved by</th>
                  <th scope="col">Time left</th>
                  <th scope="col">Reason</th>
                  <th scope="col" style={{ width: 190 }}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const mineRow = isMine(r);
                  const low = r.left < LOW_MS;
                  return (
                    <tr key={r.udid}>
                      <td>{deviceCell(r)}</td>
                      <td>
                        <span className="inline-flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="grid h-6 w-6 place-items-center rounded-full bg-inset text-[10px] font-semibold text-text-secondary"
                            style={{ boxShadow: '0 0 0 1px var(--line)' }}
                          >
                            {initialsOf(who(r))}
                          </span>
                          <span className="min-w-0">
                            <span className="block">{who(r)}</span>
                            {r.reservedByName && r.reservedBy.includes('@') && (
                              <span className="block text-xs leading-4 text-text-muted">
                                {r.reservedBy}
                              </span>
                            )}
                          </span>
                          {mineRow && (
                            <span style={muted} className="text-xs">
                              (you)
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
                        <span className="inline-flex items-center gap-1.5">
                          <StatusDot color={STATE_COLOR[low ? 'warn' : 'held']} size={8} />
                          <span
                            style={
                              low ? { color: 'var(--state-warn)', fontWeight: 500 } : undefined
                            }
                          >
                            {formatRemaining(r.left)}
                          </span>
                        </span>
                        <div className="text-xs leading-4 text-text-muted">
                          until {clock(r.reservedUntil)}
                        </div>
                        <div
                          className="mt-1.5 h-1 w-28 overflow-hidden rounded-full bg-inset"
                          role="img"
                          aria-label={`${Math.round(r.pct)}% of the reservation has passed`}
                        >
                          <div
                            className="h-full rounded-full"
                            style={{
                              width: `${r.pct}%`,
                              background: low ? 'var(--state-warn)' : 'var(--state-held)',
                              opacity: low ? 1 : 0.7,
                            }}
                          />
                        </div>
                      </td>
                      <td style={{ maxWidth: 260 }}>{r.reservationReason ?? '—'}</td>
                      <td className="actions">
                        {mayRelease(r) &&
                          (confirm === r.udid ? (
                            <span className="inline-flex items-center gap-1.5">
                              <Btn variant="ghost" size="sm" onClick={() => setConfirm(null)}>
                                Keep
                              </Btn>
                              <Btn
                                variant="primary"
                                size="sm"
                                disabled={busy === r.udid}
                                onClick={() => void release(r.udid)}
                              >
                                {busy === r.udid ? '…' : 'Release now'}
                              </Btn>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5">
                              {mineRow && (
                                <Btn
                                  variant="ghost"
                                  size="sm"
                                  disabled={busy === r.udid}
                                  onClick={() => void extend(r)}
                                  title="Hold it one hour longer"
                                >
                                  +1 hour
                                </Btn>
                              )}
                              <Btn variant="outline" size="sm" onClick={() => setConfirm(r.udid)}>
                                Release
                              </Btn>
                            </span>
                          ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex items-center justify-between border-t border-line px-4 py-2.5 text-xs leading-4 text-text-muted">
          <span>
            Showing <span className="font-medium text-text-secondary">{rows.length}</span> of{' '}
            {all.length} reservations
          </span>
          <span className="hidden sm:inline">
            Times in {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </span>
        </div>
      </Panel>

      {dialog && (
        <ReserveDialog
          choices={free}
          initialUdid={dialog.udid}
          onClose={() => setDialog(null)}
          onReserved={() => {
            setDialog(null);
            refetch();
          }}
        />
      )}
    </Page>
  );
};

/**
 * The reservations on one clock, each bar running from when the hold began to when the device
 * frees up, with now marked.
 */
function ReservationTimeline({
  rows,
  now,
  isMine,
}: {
  rows: Row[];
  now: number;
  isMine: (r: Reservation) => boolean;
}) {
  // From when the earliest hold began (at most six hours back), so a long one shows its length.
  const start =
    Math.floor(Math.max(Math.min(now, ...rows.map((r) => r.reservedAt)), now - 6 * HOUR) / HOUR) *
    HOUR;
  const end = Math.max(
    start + 3 * HOUR,
    Math.ceil(Math.max(...rows.map((r) => r.reservedUntil)) / HOUR) * HOUR,
  );
  const step = Math.ceil((end - start) / HOUR / 8);
  const ticks: number[] = [];
  for (let t = start; t <= end; t += step * HOUR) ticks.push(t);
  const pos = (t: number) =>
    `${((Math.min(Math.max(t, start), end) - start) / (end - start)) * 100}%`;
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[760px] px-5 py-4">
        <div className="grid grid-cols-[220px_minmax(0,1fr)] items-end gap-4 pb-2">
          <span className="text-[11.5px] font-medium text-text-muted">Device</span>
          <div className="relative h-4">
            {ticks.map((t) => (
              <span
                key={t}
                className="tabnum absolute -translate-x-1/2 text-[11px] text-text-faint"
                style={{ left: pos(t) }}
              >
                {clock(t)}
              </span>
            ))}
          </div>
        </div>
        <div className="relative">
          <div className="pointer-events-none absolute inset-y-0 left-[236px] right-0">
            {ticks.map((t) => (
              <span key={t} className="absolute inset-y-0 w-px bg-line" style={{ left: pos(t) }} />
            ))}
            <span
              className="absolute inset-y-0 z-10 w-px"
              style={{ left: pos(now), background: 'var(--state-error)' }}
            >
              <span
                className="tabnum absolute -top-1 left-1/2 -translate-x-1/2 rounded px-1 py-px text-[10px] font-semibold text-white"
                style={{ background: 'var(--state-error)' }}
              >
                {clock(now)}
              </span>
            </span>
          </div>
          <ul className="m-0 list-none divide-y divide-line border-t border-line p-0">
            {rows.map((r) => (
              <li
                key={r.udid}
                className="grid grid-cols-[220px_minmax(0,1fr)] items-center gap-4 py-3"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="grid h-7 w-7 flex-none place-items-center rounded-control border border-line bg-canvas text-text-secondary">
                    {r.platform && <PlatformBadge os={r.platform} size={14} />}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] font-medium text-ink">
                      {r.name}
                    </span>
                    <span className="block truncate text-xs leading-4 text-text-muted">
                      {r.reservedByName ?? r.reservedBy}
                      {isMine(r) ? ' · you' : ''}
                    </span>
                  </span>
                </div>
                <div className="relative h-8">
                  <div
                    className="absolute inset-y-0 flex items-center overflow-hidden rounded-control px-2.5 text-xs font-medium"
                    style={{
                      left: pos(r.reservedAt),
                      right: `calc(100% - ${pos(r.reservedUntil)})`,
                      background: isMine(r)
                        ? 'color-mix(in srgb, var(--state-held) 14%, var(--surface-raised))'
                        : 'var(--surface-inset)',
                      boxShadow: `inset 0 0 0 1px ${isMine(r) ? 'color-mix(in srgb, var(--state-held) 30%, transparent)' : 'var(--line)'}`,
                    }}
                    title={`${clock(r.reservedAt)} to ${clock(r.reservedUntil)}`}
                  >
                    <span className="truncate">
                      {clock(r.reservedAt)}–{clock(r.reservedUntil)}
                      <span className="ml-2 font-normal opacity-75">
                        {formatRemaining(r.left)} left
                      </span>
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <div className="mt-3 flex items-center gap-5 text-xs text-text-muted">
          <span className="flex items-center gap-1.5">
            <span
              className="h-2.5 w-4 rounded-sm"
              style={{
                background: 'color-mix(in srgb, var(--state-held) 14%, var(--surface-raised))',
                boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--state-held) 30%, transparent)',
              }}
            />
            Yours
          </span>
          <span className="flex items-center gap-1.5">
            <span
              className="h-2.5 w-4 rounded-sm bg-inset"
              style={{ boxShadow: 'inset 0 0 0 1px var(--line)' }}
            />
            Others
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-3 w-px" style={{ background: 'var(--state-error)' }} />
            Now
          </span>
        </div>
      </div>
    </div>
  );
}

/** One device's outcome in a bulk action. */
export interface BulkResult {
  label: string;
  ok: boolean;
  message?: string;
}

/** The Hub's reason for a refused device change, with the permission a 403 names. */
export function bulkErrorText(err: unknown): string {
  const e = err as ApiError | null;
  if (e?.status === 403) {
    return e.permission ? `Forbidden: needs ${e.permission}` : `Forbidden: ${e.message}`;
  }
  if (e?.status === 409) return `Refused while leased or reserved: ${e.message}`;
  return e?.message || 'Request failed';
}

/** Runs `fn` for each target at once and reports every target's outcome. */
export async function runBulk<T>(
  targets: T[],
  label: (t: T) => string,
  fn: (t: T) => Promise<unknown>,
): Promise<BulkResult[]> {
  const settled = await Promise.allSettled(targets.map((t) => fn(t)));
  return settled.map((r, i) =>
    r.status === 'fulfilled'
      ? { label: label(targets[i]), ok: true }
      : { label: label(targets[i]), ok: false, message: bulkErrorText(r.reason) },
  );
}

export interface ReserveDialogProps {
  onClose: () => void;
  onReserved: () => void;
  /**
   * Devices chosen elsewhere (the Devices selection). The UDID and owner fields are then hidden:
   * the Hub makes the caller the owner. Each device is reserved separately.
   */
  devices?: { udid: string; name: string }[];
  /** With `devices`: every device's outcome, reported before `onReserved`. */
  onResults?: (results: BulkResult[]) => void;
  /**
   * The free devices to choose one from (the Reservations page). Without `devices` or `choices` the
   * dialog asks for a UDID.
   */
  choices?: DashboardDevice[];
  /** With `choices`: the one chosen to start with. */
  initialUdid?: string;
}

const HOURS = [1, 2, 4, 8];

export function ReserveDialog({
  onClose,
  onReserved,
  devices,
  onResults,
  choices,
  initialUdid,
}: ReserveDialogProps) {
  const { me } = useMe();
  const [pickedUdid, setPickedUdid] = useState(initialUdid ?? choices?.[0]?.udid ?? '');
  const picking = !devices && !!choices && choices.length > 0;
  const chosen = picking ? choices!.filter((d) => d.udid === pickedUdid) : [];
  const preset =
    devices && devices.length > 0 ? devices : picking && chosen.length > 0 ? chosen : null;
  const [udid, setUdid] = useState('');
  const [who, setWho] = useState('');
  const [hours, setHours] = useState<number>(picking ? 2 : 1);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const ready = preset ? true : !!udid.trim() && !!who.trim();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setErr(null);
    const body = {
      // The Hub ignores this and records the caller; the type still asks for it.
      reservedBy: preset ? (me.email ?? me.actor.id) : who.trim(),
      duration: Math.max(1, Math.round(hours)) * 3600_000,
      reason: reason.trim() || null,
    };
    if (preset) {
      const results = await runBulk(
        preset,
        (d) => d.name,
        (d) => reserveDevice(d.udid, body),
      );
      onResults?.(results);
      // On the Reservations page nobody reads a result list: a refusal stays in the dialog.
      const refused = results.filter((r) => !r.ok);
      if (picking && refused.length > 0) {
        setErr(refused.map((r) => `${r.label}: ${r.message}`).join(' · '));
        setBusy(false);
        return;
      }
      onReserved();
      return;
    }
    try {
      await reserveDevice(udid.trim(), body);
      onReserved();
    } catch (e2: any) {
      setErr(e2?.message ?? 'Reserve failed');
      setBusy(false);
    }
  };

  const input = { ...controlStyle, width: '100%' };
  const until = new Date(Date.now() + Math.max(1, Math.round(hours)) * 3600_000);

  return (
    <Dialog
      title={
        preset && !picking
          ? `Reserve ${preset.length === 1 ? preset[0].name : `${preset.length} devices`}`
          : 'Reserve a device'
      }
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      actions={
        <>
          <span className="tabnum mr-auto self-center text-xs text-text-muted">
            Held until{' '}
            <span className="font-medium text-text-secondary">
              {until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
            {until.toDateString() === new Date().toDateString()
              ? ' today'
              : ` on ${until.toLocaleDateString()}`}
          </span>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn type="submit" variant="primary" size="lg" disabled={busy || !ready}>
            {busy ? 'Reserving…' : 'Reserve'}
          </Btn>
        </>
      }
    >
      {picking ? (
        <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
          <legend style={{ fontSize: 14, lineHeight: '20px', fontWeight: 500, marginBottom: 6 }}>
            Device
          </legend>
          <ul className="m-0 max-h-[240px] list-none divide-y divide-line overflow-y-auto rounded-control border border-line p-0">
            {choices!.map((d) => {
              const on = pickedUdid === d.udid;
              return (
                <li key={d.id}>
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => setPickedUdid(d.udid)}
                    className={`flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors duration-150 ease-out ${
                      on ? 'bg-brand-soft' : 'hover:bg-inset'
                    }`}
                  >
                    <span className="grid h-8 w-8 flex-none place-items-center rounded-control border border-line bg-raised text-text-secondary">
                      <PlatformBadge os={d.platform} size={14} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-ink">
                        {d.name}
                      </span>
                      <span className="block truncate text-xs leading-4 text-text-muted">
                        {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version}
                        {d.node_host ? ` · ${d.node_host.split('.')[0]}` : ''}
                      </span>
                    </span>
                    <span
                      aria-hidden="true"
                      className={`grid h-4 w-4 place-items-center rounded-full border ${
                        on ? 'border-brand bg-brand' : 'border-line-strong'
                      }`}
                    >
                      {on && <span className="h-1.5 w-1.5 rounded-full bg-on-brand" />}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </fieldset>
      ) : preset ? (
        <div style={{ fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' }}>
          Reserved for you. Each device is reserved on its own; one that is busy or already reserved
          is reported and the rest go ahead.
        </div>
      ) : (
        <>
          <Field label="UDID">
            <input
              className="mono"
              value={udid}
              placeholder="device udid"
              onChange={(e) => setUdid(e.target.value)}
              style={input}
            />
          </Field>
          <Field label="Reserved by">
            <input
              value={who}
              placeholder="email or username"
              onChange={(e) => setWho(e.target.value)}
              style={input}
            />
          </Field>
        </>
      )}
      <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
        <legend style={{ fontSize: 14, lineHeight: '20px', fontWeight: 500, marginBottom: 6 }}>
          For how long
        </legend>
        <div className="flex items-center gap-2">
          {HOURS.map((h) => (
            <button
              key={h}
              type="button"
              aria-pressed={hours === h}
              onClick={() => setHours(h)}
              // The ring is a shadow: a button's border is reset by the page's base styles.
              style={{
                boxShadow: `inset 0 0 0 1px ${hours === h ? 'var(--text-primary)' : 'var(--line)'}`,
              }}
              className={`h-9 flex-1 whitespace-nowrap rounded-control text-[13px] font-medium transition-colors duration-150 ease-out ${
                hours === h ? 'bg-canvas text-ink' : 'text-text-secondary hover:bg-inset'
              }`}
            >
              {h} {h === 1 ? 'hour' : 'hours'}
            </button>
          ))}
          <input
            aria-label="Other number of hours"
            value={HOURS.includes(hours) ? '' : String(hours)}
            placeholder="Other"
            inputMode="numeric"
            onChange={(e) => setHours(Number(e.target.value.replace(/\D/g, '')) || 1)}
            style={{ ...controlStyle, width: 72 }}
          />
        </div>
      </fieldset>
      <Field label="Reason (optional)">
        <input
          value={reason}
          placeholder="e.g. manual bug repro"
          onChange={(e) => setReason(e.target.value)}
          style={input}
        />
      </Field>
      {err && <FieldError>{err}</FieldError>}
    </Dialog>
  );
}
