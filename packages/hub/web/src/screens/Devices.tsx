// The Devices page in the Control Room layout: how many phones are ready, which need a look, the
// inventory as a list or a grid, a bar of actions for what is selected, and a drawer for one
// device. Every figure is the Hub's; "Busy" keeps the word the rest of the product uses.

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Btn,
  EmptyState,
  ErrorBanner,
  IconChevDown,
  IconChevRight,
  IconChevUp,
  IconDownload,
  IconGrid,
  IconList,
  IconReserve,
  IconSearch,
  IconX,
  Input,
  Panel,
  Platform,
  STATE_COLOR,
  Skeleton,
  Status,
  StatusDot,
  useEscapeToClose,
} from '../primitives';
import type { StateTone } from '../primitives';
import {
  blockDevice,
  fetchDevices,
  quarantineDevice,
  unblockDevice,
  unquarantineDevice,
  useResource,
} from '../api';
import type { ApiError } from '../api';
import { DeviceMetadata } from './DeviceMetadata';
import { useMe } from '../LoginGate';
import type { DashboardDevice } from '../types';
import { THERMAL, warningLabel } from '../health';
import { relTime } from '../format';
import { connectionState, deviceState } from './RemoteControl';
import { FilterPill } from './Sessions';
import type { FilterPillOption } from './Sessions';
import { Page, sectionStyle } from './Account';
import { ReserveDialog, runBulk } from './Reservations';
import { shortWhen } from '../bookingModel';
import { notReadyMessage } from '../notReady';
import type { BulkResult } from './Reservations';
import { BulkResults, TagDialog } from './Other';
import { DeviceDetailBody } from './DeviceDetail';
import { DeviceHistoryBody } from './DeviceHistory';

const NO_NODE = '__none__';
const STATUS_ORDER = ['free', 'busy', 'reserved', 'blocked', 'offline'] as const;
type StatusKey = (typeof STATUS_ORDER)[number];
const STATUS_TONE: Record<string, { tone: StateTone; label: string }> = {
  free: { tone: 'ok', label: 'Available' },
  busy: { tone: 'busy', label: 'Busy' },
  reserved: { tone: 'held', label: 'Reserved' },
  blocked: { tone: 'warn', label: 'Blocked' },
  offline: { tone: 'off', label: 'Offline' },
};
const statusTone = (s: string) => STATUS_TONE[s] ?? STATUS_TONE.offline;

/** "Booked 14:00": someone's booking starts within a day (XEN-132), beside the state word. */
const BookedNote = ({ d }: { d: DashboardDevice }) => {
  const b = d.next_booking;
  if (!b) return null;
  const until = new Date(b.endsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return (
    <span
      className="tabnum text-xs text-text-muted"
      title={`Booked by ${b.bookedBy}, ${shortWhen(b.startsAt)} to ${until}`}
    >
      Booked {shortWhen(b.startsAt)}
    </span>
  );
};

/**
 * The one status a device shows first. A phone its Node cannot reach is not usable, so a
 * lifecycle of Available gives way to the connection; any other lifecycle (leased, reserved,
 * blocked) still matters while unplugged and stays first, with the connection under it (XEN-101).
 */
export const primaryStatus = (d: DashboardDevice): { tone: StateTone; label: string } => {
  if (!d.state) return statusTone(d.status);
  const connected = !d.connection || d.connection === 'CONNECTED';
  if (!connected && d.state === 'AVAILABLE') return connectionState(d.connection!);
  // Never granted while another Node reports the same udid: counted as blocked, so shown so.
  if (d.identity_conflict && d.state === 'AVAILABLE') return statusTone('blocked');
  return deviceState(d.state);
};

/** The connection, under the status, only when it adds something the status does not say. */
const connectionNote = (d: DashboardDevice) =>
  d.state && d.connection && d.connection !== 'CONNECTED' && d.state !== 'AVAILABLE'
    ? connectionState(d.connection)
    : null;

/** What is wrong with a device, in words; empty when nothing is. */
const issuesOf = (d: DashboardDevice): string[] => {
  const out: string[] = [];
  const note = connectionNote(d);
  if (note) out.push(note.label);
  const why = notReadyMessage(d.connection, d.not_ready_reason);
  if (why) out.push(why);
  if (d.identity_conflict) out.push('Same UDID on another Node');
  for (const w of d.health_warnings ?? []) out.push(warningLabel(w));
  if (d.status === 'offline' && out.length === 0) out.push('Not reachable');
  if (d.status === 'blocked' && out.length === 0) out.push('In maintenance');
  return out;
};

const caption = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' } as const;

const SORTS: Record<string, string> = {
  name: 'Name',
  status: 'Status',
  platform: 'Platform',
  node: 'Node',
  battery: 'Battery',
};
type SortKey = keyof typeof SORTS;

const compare = (key: SortKey, a: DashboardDevice, b: DashboardDevice): number => {
  const byName = a.name.localeCompare(b.name);
  switch (key) {
    case 'status':
      return (
        STATUS_ORDER.indexOf(a.status as StatusKey) - STATUS_ORDER.indexOf(b.status as StatusKey) ||
        byName
      );
    case 'platform':
      return a.platform.localeCompare(b.platform) || byName;
    case 'node':
      return (a.node_host ?? '').localeCompare(b.node_host ?? '') || byName;
    case 'battery':
      // Lowest first; a device that reports none sorts last.
      return (a.battery ?? 101) - (b.battery ?? 101) || byName;
    default:
      return byName;
  }
};

/** A cell that would be read as a formula by a spreadsheet is kept as text. */
const csvCell = (v: unknown): string => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const exportCsv = (rows: DashboardDevice[]) => {
  const head = [
    'name',
    'udid',
    'platform',
    'version',
    'status',
    'node',
    'battery',
    'thermal',
    'tags',
  ];
  const lines = rows.map((d) =>
    [
      d.name,
      d.udid,
      d.platform,
      d.version,
      primaryStatus(d).label,
      d.node_host ?? '',
      d.battery ?? '',
      d.thermal ?? '',
      (d.tags ?? []).join(' '),
    ]
      .map(csvCell)
      .join(','),
  );
  const url = URL.createObjectURL(
    new Blob([[head.join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = `devices-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
};

/** The phone as a small glyph with its state beside it. */
function Glyph({ d, small }: { d: DashboardDevice; small?: boolean }) {
  return (
    <span
      className="relative grid flex-none place-items-center rounded-control border border-line bg-canvas text-text-secondary"
      style={{ width: small ? 32 : 36, height: small ? 32 : 36 }}
    >
      <Platform os={d.platform} size={14} />
      <span
        className="absolute -bottom-0.5 -right-0.5 rounded-full border-2 border-raised"
        style={{ width: 10, height: 10, background: STATE_COLOR[primaryStatus(d).tone] }}
      />
    </span>
  );
}

const Battery = ({ value }: { value: number | null }) => {
  if (value == null)
    return <span style={{ ...caption, color: 'var(--text-muted)' }}>No battery data</span>;
  const low = value < 25;
  return (
    <span className="inline-flex items-center gap-2" title={`Battery ${value}%`}>
      <span className="h-1.5 w-14 overflow-hidden rounded-full bg-inset">
        <span
          className="block h-full rounded-full"
          style={{
            width: `${value}%`,
            background: low
              ? 'var(--state-error)'
              : value < 50
                ? 'var(--state-warn)'
                : 'var(--state-ok)',
          }}
        />
      </span>
      <span
        className="tabnum w-8 text-xs"
        style={{
          color: low ? 'var(--state-error-text)' : 'var(--text-secondary)',
          fontWeight: low ? 500 : 400,
        }}
      >
        {value}%
      </span>
    </span>
  );
};

const Thermal = ({ t }: { t: string | null }) => {
  if (!t) return null;
  const x = THERMAL[t];
  const hot = x?.tone === 'warn' || x?.tone === 'error';
  return (
    <span
      className="whitespace-nowrap text-xs"
      style={{
        color: hot ? 'var(--state-warn-text)' : 'var(--text-muted)',
        fontWeight: hot ? 500 : 400,
      }}
      title={`Thermal state ${x?.label ?? t}`}
    >
      {x?.label ?? t}
    </span>
  );
};

const Activity = ({ d }: { d: DashboardDevice }) => {
  if (d.current_session)
    return (
      <span className="inline-flex items-center gap-1.5">
        Session <span className="mono text-ink">{d.current_session.slice(0, 8)}</span>
      </span>
    );
  if (d.reserved_by)
    return (
      <span className="block truncate">
        {d.reserved_by}
        {d.reserved_until && (
          <span className="text-text-muted">
            {' '}
            until{' '}
            {new Date(d.reserved_until).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
        )}
      </span>
    );
  // Plugged in but not usable is not disconnected: the status column already says what it is.
  if (d.connection === 'NOT_READY') return <span className="text-text-muted">—</span>;
  if (d.status === 'offline') return <span className="text-text-muted">Disconnected</span>;
  return <span className="text-text-muted">Idle</span>;
};

/** Opens the device on Remote control; only a device its Node can reach can be watched. */
const ControlButton = ({
  d,
  onOpenDevice,
}: {
  d: DashboardDevice;
  onOpenDevice?: (udid: string) => void;
}) => (
  <Btn
    variant="outline"
    size="sm"
    disabled={!onOpenDevice || d.status === 'offline'}
    title={
      d.status === 'offline'
        ? 'This device cannot be controlled now'
        : `Open ${d.name} on Remote control`
    }
    onClick={() => onOpenDevice?.(d.udid)}
  >
    Control
  </Btn>
);

function SortHead({
  k,
  sort,
  onSort,
  children,
  className,
}: {
  k: SortKey;
  sort: { key: SortKey; dir: 1 | -1 };
  onSort: (k: SortKey) => void;
  children: ReactNode;
  className?: string;
}) {
  const on = sort.key === k;
  return (
    <th
      scope="col"
      className={className}
      aria-sort={on ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        onClick={() => onSort(k)}
        className="inline-flex items-center gap-1 hover:text-ink transition-colors duration-150"
        style={{ color: on ? 'var(--text-primary)' : undefined, font: 'inherit' }}
      >
        {children}
        {on && (sort.dir === 1 ? <IconChevUp size={12} /> : <IconChevDown size={12} />)}
      </button>
    </th>
  );
}

export const DevicesScreen = ({
  onOpenDevice,
  openId: linkedId,
  onOpenChange,
}: {
  onOpenDevice?: (udid: string) => void;
  /** The device whose drawer is open, when the address bar holds it (`#/devices/<Device.id>`). */
  openId?: string | null;
  onOpenChange?: (id: string | null, opts?: { replace?: boolean }) => void;
}) => {
  const { data: devices, loading, error, refetch } = useResource(fetchDevices);
  const { can } = useMe();

  const [statusFilter, setStatus] = useState<'all' | StatusKey>('all');
  const [platformFilter, setPlatform] = useState('all');
  const [nodeFilter, setNode] = useState('all');
  const [tagFilter, setTagFilter] = useState('all');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>(() => {
    try {
      const k = localStorage.getItem('xenon.devices.sort') as SortKey | null;
      return { key: k && k in SORTS ? k : 'name', dir: 1 };
    } catch {
      return { key: 'name', dir: 1 };
    }
  });
  const [view, setViewState] = useState<'grid' | 'list'>(() => {
    try {
      return localStorage.getItem('xenon.devices.view') === 'grid' ? 'grid' : 'list';
    } catch {
      return 'list';
    }
  });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [ownOpenId, setOwnOpenId] = useState<string | null>(null);
  const linked = onOpenChange !== undefined;
  const openId = linked ? (linkedId ?? null) : ownOpenId;
  const setOpenId = (id: string | null) => (linked ? onOpenChange(id) : setOwnOpenId(id));
  // The details drawer closes on Escape, like every side panel (useEscapeToClose); only when one
  // is open, so a stray Escape adds no history entry to the linked address.
  const closeDrawer = useCallback(() => {
    if (!openId) return;
    if (linked) onOpenChange(null);
    else setOwnOpenId(null);
  }, [openId, linked, onOpenChange]);
  useEscapeToClose(closeDrawer);
  const [tab, setTab] = useState<'overview' | 'history'>('overview');
  // Another device's drawer opens on Overview, however it was opened (a row, Back or a link).
  useEffect(() => setTab('overview'), [openId]);
  const [dialog, setDialog] = useState<{ kind: 'reserve' | 'tag'; ids: string[] } | null>(null);
  const [bulk, setBulk] = useState<{ action: string; results: BulkResult[] } | null>(null);
  const [running, setRunning] = useState<string | null>(null);

  const setView = (v: 'grid' | 'list') => {
    setViewState(v);
    try {
      localStorage.setItem('xenon.devices.view', v);
    } catch {
      /* private window: the choice lasts this visit */
    }
  };
  const sortBy = (key: SortKey) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
    try {
      localStorage.setItem('xenon.devices.sort', key);
    } catch {
      /* private window */
    }
  };

  const nodeOptions = useMemo(() => {
    const hosts = new Map<string, string>();
    let unassigned = false;
    for (const d of devices) {
      if (d.node_id) hosts.set(d.node_id, d.node_host ?? d.node_id);
      else unassigned = true;
    }
    const opts: FilterPillOption[] = [...hosts.entries()].sort((a, b) => a[1].localeCompare(b[1]));
    if (unassigned) opts.push([NO_NODE, 'No Node']);
    return [['all', 'All Nodes'] as FilterPillOption, ...opts];
  }, [devices]);
  const tagOptions = useMemo(() => {
    const tags = [...new Set(devices.flatMap((d) => d.tags ?? []))].sort();
    return [['all', 'Any tag'] as FilterPillOption, ...tags.map((t): FilterPillOption => [t, t])];
  }, [devices]);

  const count = (s: 'all' | StatusKey) =>
    s === 'all' ? devices.length : devices.filter((d) => d.status === s).length;
  const online = devices.length - count('offline');
  const utilisation =
    online > 0 ? Math.round(((count('busy') + count('reserved')) / online) * 100) : 0;
  const attention = devices.filter((d) => issuesOf(d).length > 0);
  const nodeCount = new Set(devices.map((d) => d.node_id).filter(Boolean)).size;

  const rows = useMemo(
    () =>
      devices
        .filter((d) => {
          if (statusFilter !== 'all' && d.status !== statusFilter) return false;
          if (platformFilter !== 'all' && d.platform !== platformFilter) return false;
          if (nodeFilter === NO_NODE ? d.node_id : nodeFilter !== 'all' && d.node_id !== nodeFilter)
            return false;
          if (tagFilter !== 'all' && !(d.tags ?? []).includes(tagFilter)) return false;
          return (
            !q || `${d.name} ${d.udid} ${d.node_host ?? ''}`.toLowerCase().includes(q.toLowerCase())
          );
        })
        .sort((a, b) => compare(sort.key, a, b) * sort.dir),
    [devices, statusFilter, platformFilter, nodeFilter, tagFilter, q, sort],
  );
  const filtersOn =
    platformFilter !== 'all' || nodeFilter !== 'all' || tagFilter !== 'all' || q !== '';
  const clearFilters = () => {
    setPlatform('all');
    setNode('all');
    setTagFilter('all');
    setQ('');
    setStatus('all');
  };

  const open = devices.find((d) => d.id === openId) ?? null;
  // A linked device this viewer cannot see (another team's pool, removed, or never there) shows
  // the page without a drawer, and the address drops the id in place.
  useEffect(() => {
    if (linked && openId && !loading && !error && !devices.some((d) => d.id === openId)) {
      onOpenChange(null, { replace: true });
    }
  }, [linked, openId, loading, error, devices, onOpenChange]);
  const allPicked = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  // The Hub's routes take a udid, and one udid can sit on two hosts: targets are by udid.
  const targetsOf = (ids: string[]) => {
    // `id` lets the reserve dialog book the device for later (bookings are by Device.id).
    const byUdid = new Map<string, { udid: string; name: string; tags: string[]; id: string }>();
    for (const d of devices) {
      if (ids.includes(d.id) && !byUdid.has(d.udid))
        byUdid.set(d.udid, { udid: d.udid, name: d.name, tags: d.tags ?? [], id: d.id });
    }
    return [...byUdid.values()];
  };
  // Maintenance routes take the device's id, so two hosts' phones with one udid are both acted on.
  const blockTargetsOf = (ids: string[]) =>
    devices.filter((d) => ids.includes(d.id)).map((d) => ({ id: d.id, name: d.name }));
  const finish = (action: string, results: BulkResult[]) => {
    setBulk({ action, results });
    refetch();
  };
  // Quarantine one device with a reason, or return it; the Hub refuses (409) one in use.
  const quarantine = async (id: string, name: string, on: boolean) => {
    let reason = '';
    if (on) {
      reason = (
        window.prompt(`Why quarantine ${name}? The reason is kept in its history.`) ?? ''
      ).trim();
      if (!reason) return;
    }
    setRunning(on ? 'Quarantine' : 'Unquarantine');
    setBulk(null);
    let result: BulkResult;
    try {
      await (on ? quarantineDevice(id, reason) : unquarantineDevice(id));
      result = { label: name, ok: true };
    } catch (err) {
      const e = err as ApiError;
      result = {
        label: name,
        ok: false,
        message: e.status === 409 ? 'In use or reserved: try again once it is free' : e.message,
      };
    }
    setRunning(null);
    finish(on ? 'Quarantine' : 'Unquarantine', [result]);
  };
  const runAction = async (action: 'Block' | 'Unblock', ids: string[]) => {
    setRunning(action);
    setBulk(null);
    const results = await runBulk(
      blockTargetsOf(ids),
      (t) => t.name,
      (t) => (action === 'Block' ? blockDevice(t.id) : unblockDevice(t.id)),
    );
    setRunning(null);
    finish(action, results);
  };
  // Only what is on screen: a device hidden by a filter or gone after a refresh is not acted on.
  const shownIds = new Set(rows.map((r) => r.id));
  const pickedIds = [...selected].filter((id) => shownIds.has(id));
  const openDevice = (id: string) => {
    setOpenId(id);
    setTab('overview');
  };

  return (
    <Page
      title="Devices"
      subtitle={
        devices.length > 0
          ? `${devices.length} ${devices.length === 1 ? 'device' : 'devices'} across ${nodeCount} ${nodeCount === 1 ? 'Node' : 'Nodes'}`
          : 'The phones, emulators and simulators your Nodes report'
      }
    >
      {error && <ErrorBanner error={error} onRetry={refetch} />}

      {/* Ready now, and what needs a look */}
      <section
        aria-label="Fleet"
        className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] overflow-hidden rounded-card border border-line bg-raised"
        style={sectionStyle}
      >
        <div className="p-5">
          {loading && devices.length === 0 ? (
            <Skeleton height={110} />
          ) : (
            <>
              <div className="text-sm leading-5 font-medium text-text-secondary">
                Ready to run now
              </div>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="tabnum text-[40px] leading-none font-semibold tracking-[-1.2px]">
                  {count('free')}
                </span>
                <span className="text-[15px] text-text-muted">
                  of {online} online {online === 1 ? 'device' : 'devices'}
                </span>
                <span className="tabnum ml-auto rounded-control bg-inset px-2 py-1 text-xs font-medium text-text-secondary">
                  {utilisation}% in use
                </span>
              </div>
              <div
                className="mt-5 flex h-2 gap-[3px]"
                role="img"
                aria-label={STATUS_ORDER.map((s) => `${statusTone(s).label} ${count(s)}`).join(
                  ', ',
                )}
              >
                {STATUS_ORDER.map(
                  (s) =>
                    count(s) > 0 && (
                      <div
                        key={s}
                        className="rounded-full"
                        style={{ flex: count(s), background: STATE_COLOR[statusTone(s).tone] }}
                      />
                    ),
                )}
              </div>
              <dl className="m-0 mt-4 grid grid-cols-2 sm:grid-cols-5 gap-x-6 gap-y-3">
                {STATUS_ORDER.map((s) => (
                  <div key={s} className="min-w-0">
                    <dt className="flex items-center gap-1.5 whitespace-nowrap text-xs text-text-muted">
                      <StatusDot color={STATE_COLOR[statusTone(s).tone]} size={8} />
                      {statusTone(s).label}
                    </dt>
                    <dd className="tabnum m-0 mt-0.5 pl-3.5 text-[15px] font-semibold">
                      {count(s)}
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          )}
        </div>
        <div className="flex min-w-0 flex-col border-t border-line lg:border-t-0 lg:border-l bg-canvas">
          <div className="flex items-center gap-2 px-5 pt-5 pb-2">
            <span className="font-semibold text-ink">Needs attention</span>
            {attention.length > 0 && (
              <span
                className="tabnum text-xs font-medium"
                style={{ color: 'var(--state-warn-text)' }}
              >
                {attention.length}
              </span>
            )}
          </div>
          {attention.length === 0 ? (
            <p className="m-0 px-5 pb-5 text-sm text-text-muted">
              Every device is reachable and healthy.
            </p>
          ) : (
            <ul className="m-0 list-none p-0 px-2 pb-3 max-h-[200px] overflow-y-auto">
              {attention.map((d) => (
                <li key={d.id}>
                  <button
                    type="button"
                    onClick={() => openDevice(d.id)}
                    className="group flex w-full items-center gap-3 rounded-control px-3 py-2 text-left hover:bg-raised transition-colors duration-150"
                  >
                    <Glyph d={d} small />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-ink">{d.name}</span>
                      <span className="block truncate" style={caption}>
                        {issuesOf(d).join(' · ')}
                      </span>
                    </span>
                    <IconChevRight size={16} style={{ color: 'var(--text-faint)' }} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {bulk && <BulkResults {...bulk} onDismiss={() => setBulk(null)} />}

      {/* The inventory */}
      <Panel noPad style={{ ...sectionStyle, minWidth: 0 }}>
        <div
          role="tablist"
          aria-label="Status"
          className="flex gap-1 overflow-x-auto border-b border-line px-3"
        >
          {(['all', ...STATUS_ORDER] as const).map((k) => {
            const on = statusFilter === k;
            return (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setStatus(k)}
                className={`relative h-11 flex-none inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ${
                  on ? 'text-ink' : 'text-text-muted hover:text-ink'
                }`}
              >
                {k === 'all' ? 'All devices' : statusTone(k).label}
                <span
                  className={`tabnum text-xs ${on ? 'text-text-secondary' : 'text-text-muted'}`}
                >
                  {count(k)}
                </span>
                {on && <span className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-ink" />}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <Input
            placeholder="Search name, UDID or Node"
            icon={<IconSearch size={16} style={{ color: 'var(--text-muted)' }} />}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ flex: '1 1 200px', minWidth: 180, maxWidth: 320 }}
          />
          <FilterPill
            label="platform"
            value={platformFilter}
            setValue={setPlatform}
            options={[
              ['all', 'All'],
              ['android', 'Android'],
              ['ios', 'iOS'],
            ]}
          />
          <FilterPill label="Node" value={nodeFilter} setValue={setNode} options={nodeOptions} />
          <FilterPill
            label="tags"
            value={tagFilter}
            setValue={setTagFilter}
            options={tagOptions}
            disabled={tagOptions.length === 1}
            title={tagOptions.length === 1 ? 'No device has a tag yet' : undefined}
          />
          {view === 'grid' && (
            <FilterPill
              label="Sort"
              value={sort.key}
              setValue={(v) => sortBy(v as SortKey)}
              options={Object.entries(SORTS) as FilterPillOption[]}
            />
          )}
          {filtersOn && (
            <Btn variant="secondary" size="sm" onClick={clearFilters}>
              Clear filters
            </Btn>
          )}
          <div className="ml-auto flex items-center gap-2">
            <Btn
              variant="outline"
              size="sm"
              icon={<IconDownload size={14} />}
              disabled={rows.length === 0}
              onClick={() => exportCsv(rows)}
              title="The devices shown, as a CSV file"
            >
              Export
            </Btn>
            <div
              role="group"
              aria-label="Layout"
              className="inline-flex rounded-control border border-line bg-inset p-0.5"
            >
              {(
                [
                  ['list', 'List view', IconList],
                  ['grid', 'Grid view', IconGrid],
                ] as const
              ).map(([key, label, Ic]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setView(key)}
                  aria-label={label}
                  title={label}
                  aria-pressed={view === key}
                  className="inline-flex p-1.5 rounded-[4px]"
                  style={{
                    color: view === key ? 'var(--text-primary)' : 'var(--text-muted)',
                    background: view === key ? 'var(--surface-raised)' : 'transparent',
                    boxShadow: view === key ? '0 0 0 1px var(--line-control)' : 'none',
                  }}
                >
                  <Ic size={16} />
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading && devices.length === 0 ? (
          <div aria-busy="true" className="p-4 space-y-3">
            <Skeleton height={20} />
            <Skeleton height={20} />
            <Skeleton height={20} />
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={IconGrid}
            title={devices.length === 0 ? 'No devices attached' : 'No devices match these filters'}
            note={
              devices.length === 0
                ? 'Start a Node and attach Android or iOS devices or simulators.'
                : 'Try another search, or clear the filters to see the whole fleet.'
            }
            action={
              devices.length > 0 && (
                <Btn variant="outline" size="sm" onClick={clearFilters}>
                  Clear filters
                </Btn>
              )
            }
          />
        ) : view === 'list' ? (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col" style={{ width: 36 }}>
                    <input
                      type="checkbox"
                      aria-label="Select all shown"
                      checked={allPicked}
                      onChange={() =>
                        setSelected(allPicked ? new Set() : new Set(rows.map((r) => r.id)))
                      }
                      style={{ margin: 0, accentColor: 'var(--brand)' }}
                    />
                  </th>
                  <SortHead k="name" sort={sort} onSort={sortBy}>
                    Device
                  </SortHead>
                  <SortHead k="status" sort={sort} onSort={sortBy}>
                    Status
                  </SortHead>
                  <SortHead k="node" sort={sort} onSort={sortBy}>
                    Node
                  </SortHead>
                  <SortHead k="battery" sort={sort} onSort={sortBy}>
                    Health
                  </SortHead>
                  <th scope="col">Activity</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((d) => {
                  const s = primaryStatus(d);
                  const note = connectionNote(d);
                  const why = notReadyMessage(d.connection, d.not_ready_reason);
                  return (
                    <tr
                      key={d.id}
                      onClick={() => openDevice(d.id)}
                      style={{
                        cursor: 'pointer',
                        background:
                          openId === d.id
                            ? 'var(--surface-inset)'
                            : selected.has(d.id)
                              ? 'var(--brand-soft)'
                              : undefined,
                      }}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          aria-label={`Select ${d.name} · ${s.label}`}
                          checked={selected.has(d.id)}
                          onChange={() => toggle(d.id)}
                          style={{ margin: 0, accentColor: 'var(--brand)' }}
                        />
                      </td>
                      <td style={{ maxWidth: 320 }}>
                        <div className="flex min-w-0 items-center gap-3">
                          <Glyph d={d} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate font-medium text-ink">{d.name}</span>
                              <span className="flex-none" style={caption}>
                                {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version}
                              </span>
                            </div>
                            <div
                              className="mono truncate text-xs"
                              style={{ color: 'var(--text-muted)' }}
                              title={d.udid}
                            >
                              {d.udid}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <span className="inline-flex flex-wrap items-center gap-x-2">
                          <Status tone={s.tone} size="sm">
                            {s.label}
                          </Status>
                          <BookedNote d={d} />
                        </span>
                        {note && (
                          <div className="text-xs" style={{ color: 'var(--state-warn-text)' }}>
                            {note.label}
                          </div>
                        )}
                        {why && (
                          <div className="text-xs" style={{ color: 'var(--state-warn-text)' }}>
                            {why}
                          </div>
                        )}
                        {d.identity_conflict && (
                          <div className="text-xs" style={{ color: 'var(--state-warn-text)' }}>
                            Same UDID on another Node
                          </div>
                        )}
                      </td>
                      <td className="mono whitespace-nowrap text-xs">
                        {d.node_host ? (
                          d.node_host.split('.')[0]
                        ) : (
                          <span className="text-text-muted">—</span>
                        )}
                      </td>
                      <td>
                        <div className="flex items-center gap-4">
                          <Battery value={d.battery} />
                          <Thermal t={d.thermal} />
                        </div>
                      </td>
                      <td style={{ maxWidth: 220 }} className="text-xs text-text-secondary">
                        <Activity d={d} />
                      </td>
                      <td onClick={(e) => e.stopPropagation()} style={{ textAlign: 'right' }}>
                        <ControlButton d={d} onOpenDevice={onOpenDevice} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 bg-canvas p-4">
            {rows.map((d) => {
              const s = primaryStatus(d);
              return (
                <div
                  key={d.id}
                  onClick={() => openDevice(d.id)}
                  className="flex cursor-pointer flex-col rounded-card border bg-raised p-4 transition-colors duration-150"
                  style={{
                    borderColor:
                      selected.has(d.id) || openId === d.id ? 'var(--brand)' : 'var(--line)',
                  }}
                >
                  <div className="flex items-start gap-3">
                    <Glyph d={d} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-ink">{d.name}</div>
                      <div className="truncate" style={caption}>
                        {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version} ·{' '}
                        {d.node_host ? d.node_host.split('.')[0] : 'no Node'}
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      aria-label={`Select ${d.name} · ${s.label}`}
                      checked={selected.has(d.id)}
                      onChange={() => toggle(d.id)}
                      onClick={(e) => e.stopPropagation()}
                      style={{ margin: '4px 0 0', accentColor: 'var(--brand)' }}
                    />
                  </div>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <Status tone={s.tone} size="sm">
                      {s.label}
                    </Status>
                    <BookedNote d={d} />
                    {issuesOf(d)
                      .filter((i) => i !== s.label)
                      .map((i) => (
                        <span
                          key={i}
                          className="text-xs font-medium"
                          style={{ color: 'var(--state-warn-text)' }}
                        >
                          {i}
                        </span>
                      ))}
                  </div>
                  <div className="mt-3 mb-4 text-xs text-text-secondary">
                    <Activity d={d} />
                  </div>
                  <div className="mt-auto flex items-center gap-3 border-t border-line pt-3">
                    <Battery value={d.battery} />
                    <Thermal t={d.thermal} />
                    <span className="ml-auto" onClick={(e) => e.stopPropagation()}>
                      <ControlButton d={d} onOpenDevice={onOpenDevice} />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="flex items-center border-t border-line px-4 py-2.5" style={caption}>
          Showing <span className="mx-1 font-medium text-text-secondary">{rows.length}</span> of{' '}
          {devices.length} devices
        </div>
      </Panel>

      {/* What you can do to the selected devices */}
      {pickedIds.length > 0 && (
        <div className="pointer-events-none sticky bottom-4 z-10 flex justify-center">
          <div
            role="region"
            aria-label="Selection"
            className="pointer-events-auto flex max-w-full flex-wrap items-center gap-1 rounded-card bg-rail p-1.5 pl-4 text-rail-ink"
            style={{ boxShadow: 'var(--shadow-menu)' }}
          >
            <span className="tabnum whitespace-nowrap pr-2 font-medium text-white">
              {pickedIds.length} selected
            </span>
            <span className="mx-1 h-5 w-px bg-rail-2" />
            {can('reservations:own') && (
              <BarButton
                disabled={!!running}
                icon={<IconReserve size={14} />}
                onClick={() => {
                  setBulk(null);
                  setDialog({ kind: 'reserve', ids: pickedIds });
                }}
              >
                Reserve
              </BarButton>
            )}
            {can('devices:maintain') && (
              <>
                <BarButton
                  disabled={!!running}
                  onClick={() => {
                    setBulk(null);
                    setDialog({ kind: 'tag', ids: pickedIds });
                  }}
                >
                  Tags
                </BarButton>
                <BarButton disabled={!!running} onClick={() => void runAction('Block', pickedIds)}>
                  {running === 'Block' ? 'Blocking…' : 'Block'}
                </BarButton>
                <BarButton
                  disabled={!!running}
                  onClick={() => void runAction('Unblock', pickedIds)}
                >
                  {running === 'Unblock' ? 'Unblocking…' : 'Unblock'}
                </BarButton>
              </>
            )}
            <button
              type="button"
              aria-label="Clear selection"
              onClick={() => setSelected(new Set())}
              className="ml-1 grid h-8 w-8 place-items-center rounded-control text-rail-muted hover:bg-rail-2 hover:text-white transition-colors duration-150"
            >
              <IconX size={16} />
            </button>
          </div>
        </div>
      )}

      {open && (
        <aside
          aria-label="Device details"
          className="fixed bottom-0 right-0 top-14 z-30 flex w-full sm:w-[520px] flex-col overflow-hidden border-l border-line bg-raised"
          style={{ boxShadow: 'var(--shadow-menu)' }}
        >
          <header className="flex-none border-b border-line px-6 pt-5">
            <div className="flex items-start gap-3">
              <Glyph d={open} />
              <div className="min-w-0 flex-1">
                <h2 className="m-0 truncate text-[17px] leading-6 font-semibold tracking-[-0.2px] text-ink">
                  {open.name}
                </h2>
                <p
                  className="mono m-0 mt-0.5 truncate text-xs"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {open.udid}
                </p>
              </div>
              <Btn variant="secondary" size="sm" onClick={() => setOpenId(null)}>
                Close
              </Btn>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Status tone={primaryStatus(open).tone} size="sm">
                {primaryStatus(open).label}
              </Status>
              <BookedNote d={open} />
              <span style={caption}>
                {open.platform === 'ios' ? 'iOS' : 'Android'} {open.version}
                {open.node_host ? ` · ${open.node_host.split('.')[0]}` : ''}
              </span>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Btn
                variant="primary"
                disabled={!onOpenDevice || open.status === 'offline'}
                onClick={() => onOpenDevice?.(open.udid)}
              >
                Open remote control
              </Btn>
              {can('reservations:own') && (
                <Btn
                  variant="outline"
                  icon={<IconReserve size={14} />}
                  onClick={() => {
                    setBulk(null);
                    setDialog({ kind: 'reserve', ids: [open.id] });
                  }}
                >
                  Reserve
                </Btn>
              )}
            </div>
            <div role="tablist" aria-label="Device" className="-mb-px mt-4 flex gap-1">
              {(
                [
                  ['overview', 'Overview'],
                  ['history', 'History'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={tab === key}
                  onClick={() => setTab(key)}
                  className={`relative h-10 px-2 text-[13px] font-medium transition-colors duration-150 ${
                    tab === key ? 'text-ink' : 'text-text-muted hover:text-ink'
                  }`}
                >
                  {label}
                  {tab === key && (
                    <span className="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-ink" />
                  )}
                </button>
              ))}
            </div>
          </header>
          <div className="flex-1 overflow-y-auto px-6 py-5">
            {tab === 'overview' ? (
              <div className="flex flex-col gap-5">
                {issuesOf(open).length > 0 && (
                  <section
                    className="rounded-control border px-4 py-3"
                    style={{
                      borderColor: 'color-mix(in srgb, var(--state-warn) 35%, var(--line))',
                      background: 'color-mix(in srgb, var(--state-warn) 7%, var(--surface-raised))',
                    }}
                  >
                    <div className="font-semibold text-ink">Needs attention</div>
                    <div className="mt-0.5 text-sm text-text-secondary">
                      {issuesOf(open).join(' · ')}
                    </div>
                  </section>
                )}
                {(open.current_session || open.reserved_by) && (
                  <section>
                    <h3 className="m-0 text-xs font-medium text-text-muted">
                      {open.current_session ? 'Running now' : 'Reserved'}
                    </h3>
                    <div className="mt-1.5 font-medium">
                      <Activity d={open} />
                      {open.reserved_until && !open.current_session && (
                        <span style={caption}>
                          {' '}
                          · {relTime(new Date(open.reserved_until).getTime())}
                        </span>
                      )}
                    </div>
                  </section>
                )}
                <DeviceDetailBody device={open} />
                {(can('devices:maintain') || Object.keys(open.metadata ?? {}).length > 0) && (
                  <section className="flex flex-col gap-2 border-t border-line pt-4">
                    <h3 className="m-0 text-sm font-medium text-ink">Metadata</h3>
                    <DeviceMetadata
                      key={open.id}
                      deviceId={open.id}
                      metadata={open.metadata ?? {}}
                      editable={can('devices:maintain')}
                      onSaved={refetch}
                    />
                  </section>
                )}
                {(can('devices:maintain') || (open.tags ?? []).length > 0) && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
                    {(open.tags ?? []).map((t) => (
                      <span key={t} className="rounded bg-inset px-1.5 text-xs text-text-secondary">
                        {t}
                      </span>
                    ))}
                    {can('devices:maintain') && (
                      <>
                        <Btn
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setBulk(null);
                            setDialog({ kind: 'tag', ids: [open.id] });
                          }}
                        >
                          Edit tags
                        </Btn>
                        {open.state !== 'QUARANTINED' && (
                          <Btn
                            variant="outline"
                            size="sm"
                            disabled={!!running}
                            onClick={() =>
                              void runAction(open.status === 'blocked' ? 'Unblock' : 'Block', [
                                open.id,
                              ])
                            }
                          >
                            {open.status === 'blocked' ? 'Unblock' : 'Block for maintenance'}
                          </Btn>
                        )}
                        <Btn
                          variant="outline"
                          size="sm"
                          disabled={!!running}
                          onClick={() =>
                            void quarantine(open.id, open.name, open.state !== 'QUARANTINED')
                          }
                        >
                          {open.state === 'QUARANTINED' ? 'Unquarantine' : 'Quarantine'}
                        </Btn>
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <DeviceHistoryBody device={{ id: open.id, name: open.name, udid: open.udid }} />
            )}
          </div>
        </aside>
      )}

      {dialog?.kind === 'reserve' && (
        <ReserveDialog
          devices={targetsOf(dialog.ids)}
          onClose={() => setDialog(null)}
          onResults={(r) => finish('Reserve', r)}
          onReserved={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'tag' && (
        <TagDialog
          devices={devices
            .filter((d) => dialog.ids.includes(d.id))
            .map((d) => ({ id: d.id, name: d.name, tags: d.tags ?? [] }))}
          onClose={() => setDialog(null)}
          onDone={(r) => {
            setDialog(null);
            finish('Tag', r);
          }}
        />
      )}
    </Page>
  );
};

function BarButton({
  children,
  icon,
  disabled,
  onClick,
}: {
  children: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex h-8 items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 text-[13px] font-medium hover:bg-rail-2 hover:text-white transition-colors duration-150 disabled:opacity-40 disabled:cursor-not-allowed"
    >
      {icon}
      {children}
    </button>
  );
}
