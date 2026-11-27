// Devices grid, Nodes table, and stub screens for the rest.

import { useState, useMemo } from 'react';
import type { ComponentType, FormEvent } from 'react';
import type { StateTone } from '../primitives';

import {
  Status,
  StatusBadge,
  CountChips,
  Tag,
  IconX,
  Btn,
  Input,
  Panel,
  Platform,
  Heartbeat,
  fmtAge,
  EmptyState,
  ErrorBanner,
  Skeleton,
  IconSearch,
  IconGrid,
  IconList,
  IconReserve,
  IconBattery,
  IconThermal,
  IconChevRight,
  IconExternal,
  IconPlus,
  Dialog,
  Field,
  FieldError,
  controlStyle,
} from '../primitives';
import {
  fetchDevices,
  fetchNodes,
  fetchBuilds,
  useResource,
  blockDevice,
  unblockDevice,
  fetchDeviceTags,
  setDeviceTags,
  getApiKey,
  setApiKey,
} from '../api';
import { signOut, useMe } from '../LoginGate';
import type { DashboardBuild, DashboardDevice, DashboardNode } from '../types';
import { connectionState, deviceState } from './RemoteControl';
import { FilterPill, PageTitle, stickyTh } from './Sessions';
import type { FilterPillOption } from './Sessions';
import { Page, sectionStyle } from './Account';
import { BuildRow } from './Overview';
import { ReserveDialog, runBulk } from './Reservations';
import { DeviceHistoryDialog } from './DeviceHistory';
import { DeviceDetailDialog } from './DeviceDetail';
import { EnrollmentTokens } from './NodeEnrollment';
import { THERMAL, degradedLabel, warningLabel } from '../health';
import { formatBytes } from '../format';
import type { BulkResult } from './Reservations';

// =============== DEVICES SCREEN ===============
/** Sort orders of the device list. Status puts the ones that need a look (offline, blocked) last. */
const SORT_OPTIONS: FilterPillOption[] = [
  ['name', 'Name'],
  ['status', 'Status'],
  ['platform', 'Platform'],
  ['node', 'Node'],
  ['battery', 'Battery'],
];
const STATUS_ORDER: string[] = ['free', 'busy', 'reserved', 'blocked', 'offline'];
const STATUS_CHIPS: [string, string][] = [
  ['all', 'All'],
  ['free', 'Available'],
  ['busy', 'Busy'],
  ['reserved', 'Reserved'],
  ['blocked', 'Blocked'],
  ['offline', 'Offline'],
];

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
const STATUS_TONE: Record<string, { tone: StateTone; label: string }> = {
  free: { tone: 'ok', label: 'Available' },
  busy: { tone: 'busy', label: 'Busy' },
  reserved: { tone: 'held', label: 'Reserved' },
  blocked: { tone: 'warn', label: 'Blocked' },
  offline: { tone: 'off', label: 'Offline' },
};
const statusTone = (s: string) => STATUS_TONE[s] ?? STATUS_TONE.offline;

export const DevicesScreen = ({ onOpenDevice }: { onOpenDevice?: (udid: string) => void }) => {
  const [platformFilter, setPlatform] = useState<string>('all');
  const [statusFilter, setStatus] = useState<string>('all');
  const [q, setQ] = useState<string>('');
  const [nodeFilter, setNode] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<string>('all');
  // Sort order, remembered per browser like the grid or list choice.
  const [sort, setSortState] = useState<string>(() => {
    try {
      return localStorage.getItem('xenon.devices.sort') ?? 'name';
    } catch {
      return 'name';
    }
  });
  const setSort = (v: string) => {
    setSortState(v);
    try {
      localStorage.setItem('xenon.devices.sort', v);
    } catch {
      /* private window: the order lasts this visit */
    }
  };
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [view, setViewState] = useState<'grid' | 'list'>(() => {
    try {
      return localStorage.getItem('xenon.devices.view') === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const setView = (v: 'grid' | 'list') => {
    setViewState(v);
    try {
      localStorage.setItem('xenon.devices.view', v);
    } catch {
      /* private window: the choice lasts this visit */
    }
  };
  const [dialog, setDialog] = useState<'reserve' | 'tag' | 'history' | 'detail' | null>(null);
  const [bulk, setBulk] = useState<{ action: string; results: BulkResult[] } | null>(null);
  const [running, setRunning] = useState<string | null>(null);

  const { data: devices, loading, error, refetch } = useResource(fetchDevices);
  const { can } = useMe();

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

  const filtered = useMemo(
    () =>
      devices.filter((d) => {
        if (platformFilter !== 'all' && d.platform !== platformFilter) return false;
        if (statusFilter !== 'all' && d.status !== statusFilter) return false;
        if (nodeFilter === NO_NODE ? d.node_id : nodeFilter !== 'all' && d.node_id !== nodeFilter)
          return false;
        if (tagFilter !== 'all' && !(d.tags ?? []).includes(tagFilter)) return false;
        if (
          q &&
          !`${d.name} ${d.udid} ${d.node_host ?? ''}`.toLowerCase().includes(q.toLowerCase())
        )
          return false;
        return true;
      }),
    [devices, platformFilter, statusFilter, nodeFilter, tagFilter, q],
  );

  const sorted = useMemo(() => {
    const byName = (a: DashboardDevice, b: DashboardDevice) => a.name.localeCompare(b.name);
    const order: Record<string, (a: DashboardDevice, b: DashboardDevice) => number> = {
      name: byName,
      status: (a, b) =>
        STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || byName(a, b),
      platform: (a, b) => a.platform.localeCompare(b.platform) || byName(a, b),
      node: (a, b) => (a.node_host ?? '').localeCompare(b.node_host ?? '') || byName(a, b),
      // Lowest battery first, devices that report none last.
      battery: (a, b) => (a.battery ?? 101) - (b.battery ?? 101) || byName(a, b),
    };
    return [...filtered].sort(order[sort] ?? byName);
  }, [filtered, sort]);

  const counts = {
    all: devices.length,
    free: devices.filter((d) => d.status === 'free').length,
    busy: devices.filter((d) => d.status === 'busy').length,
    offline: devices.filter((d) => d.status === 'offline').length,
    reserved: devices.filter((d) => d.status === 'reserved').length,
    blocked: devices.filter((d) => d.status === 'blocked').length,
  };

  const toggleSelect = (id: string) => {
    const n = new Set(selected);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    setSelected(n);
  };

  // Selection holds tile ids; the Hub routes take a udid, and one udid can sit on two hosts.
  const targets = useMemo(() => {
    const byUdid = new Map<string, { udid: string; name: string; tags: string[] }>();
    for (const d of devices) {
      if (selected.has(d.id) && !byUdid.has(d.udid))
        byUdid.set(d.udid, { udid: d.udid, name: d.name, tags: d.tags ?? [] });
    }
    return [...byUdid.values()];
  }, [devices, selected]);

  const finish = (action: string, results: BulkResult[]) => {
    setBulk({ action, results });
    refetch();
  };

  const runAction = async (action: 'Block' | 'Unblock') => {
    setRunning(action);
    setBulk(null);
    const results = await runBulk(
      targets,
      (t) => t.name,
      (t) => (action === 'Block' ? blockDevice(t.udid) : unblockDevice(t.udid)),
    );
    setRunning(null);
    finish(action, results);
  };

  const clearFilters = () => {
    setPlatform('all');
    setStatus('all');
    setNode('all');
    setTagFilter('all');
    setQ('');
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
      <PageTitle>Devices</PageTitle>
      {/* One click per status, with how many are in it now: the lab at a glance. */}
      <div className="flex-none self-start max-w-full">
        <CountChips
          label="Status"
          value={statusFilter}
          onChange={setStatus}
          options={STATUS_CHIPS.map(([k, label]) => ({
            key: k,
            label,
            count: counts[k as keyof typeof counts],
            tone: k === 'all' ? undefined : statusTone(k).tone,
          }))}
        />
      </div>
      <div className="flex items-center gap-2 flex-wrap flex-none">
        <Input
          placeholder="Search name, UDID, Node…"
          icon={<IconSearch size={16} style={{ color: 'var(--text-muted)' }} />}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ width: 260 }}
        />
        <FilterPill
          label="platform"
          value={platformFilter}
          setValue={setPlatform}
          options={[
            ['all', 'All'],
            ['android', `Android`],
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

        <FilterPill label="Sort" value={sort} setValue={setSort} options={SORT_OPTIONS} />

        <div className="ml-auto flex gap-2 items-center">
          <span className="text-sm text-text-muted tabnum">
            {filtered.length} of {devices.length}
          </span>
          <div
            role="group"
            aria-label="Layout"
            style={{
              display: 'inline-flex',
              background: 'var(--surface-inset)',
              border: '1px solid var(--line)',
              borderRadius: 6,
              padding: 2,
            }}
          >
            {(
              [
                ['grid', 'Grid view', IconGrid],
                ['list', 'List view', IconList],
              ] as const
            ).map(([key, label, Ic]) => (
              <button
                key={key}
                onClick={() => setView(key)}
                aria-label={label}
                title={label}
                aria-pressed={view === key}
                style={{
                  display: 'inline-flex',
                  padding: 6,
                  color: view === key ? 'var(--text-primary)' : 'var(--text-muted)',
                  background: view === key ? 'var(--surface-raised)' : 'transparent',
                  boxShadow: view === key ? '0 0 0 1px var(--line)' : 'none',
                  borderRadius: 4,
                }}
              >
                <Ic size={16} />
              </button>
            ))}
          </div>
        </div>
      </div>

      {selected.size > 0 && (
        <div
          role="region"
          aria-label="Selection"
          style={{
            padding: '6px 6px 6px 12px',
            background: 'var(--surface-inset)',
            border: '1px solid var(--line)',
            borderRadius: 6,
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            fontSize: 14,
            flex: 'none',
          }}
        >
          <span className="tabnum" style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
            {selected.size} selected
          </span>
          <Btn
            variant="outline"
            size="sm"
            disabled={selected.size !== 1}
            title={
              selected.size === 1
                ? 'What this device is, and its battery, storage, memory and temperature'
                : 'Select one device to see its details'
            }
            onClick={() => setDialog('detail')}
          >
            Details
          </Btn>
          <Btn
            variant="outline"
            size="sm"
            disabled={selected.size !== 1}
            title={
              selected.size === 1
                ? 'Every change of this device’s state and connection'
                : 'Select one device to see its history'
            }
            onClick={() => setDialog('history')}
          >
            History
          </Btn>
          {can('reservations:own') && (
            <Btn
              variant="outline"
              size="sm"
              icon={<IconReserve size={14} />}
              disabled={!!running}
              onClick={() => {
                setBulk(null);
                setDialog('reserve');
              }}
            >
              Reserve
            </Btn>
          )}
          {can('devices:maintain') && (
            <>
              <Btn
                variant="outline"
                size="sm"
                disabled={!!running}
                onClick={() => {
                  setBulk(null);
                  setDialog('tag');
                }}
                title="Add or remove tags on the selected devices"
              >
                Tags
              </Btn>
              <Btn
                variant="outline"
                size="sm"
                disabled={!!running}
                onClick={() => void runAction('Block')}
                title="Put the selected devices into maintenance"
              >
                {running === 'Block' ? 'Blocking…' : 'Block'}
              </Btn>
              <Btn
                variant="outline"
                size="sm"
                disabled={!!running}
                onClick={() => void runAction('Unblock')}
                title="Return the selected devices from maintenance"
              >
                {running === 'Unblock' ? 'Unblocking…' : 'Unblock'}
              </Btn>
            </>
          )}
          <span style={{ marginLeft: 'auto' }}>
            <Btn variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
              Clear selection
            </Btn>
          </span>
        </div>
      )}

      {bulk && <BulkResults {...bulk} onDismiss={() => setBulk(null)} />}
      {dialog === 'detail' &&
        (() => {
          const one = devices.find((d) => selected.has(d.id));
          return one ? <DeviceDetailDialog device={one} onClose={() => setDialog(null)} /> : null;
        })()}
      {dialog === 'history' &&
        (() => {
          const one = devices.find((d) => selected.has(d.id));
          return one ? (
            <DeviceHistoryDialog
              device={{ id: one.id, name: one.name, udid: one.udid }}
              onClose={() => setDialog(null)}
            />
          ) : null;
        })()}
      {dialog === 'reserve' && (
        <ReserveDialog
          devices={targets}
          onClose={() => setDialog(null)}
          onResults={(r) => finish('Reserve', r)}
          onReserved={() => setDialog(null)}
        />
      )}
      {dialog === 'tag' && (
        <TagDialog
          devices={targets}
          onClose={() => setDialog(null)}
          onDone={(r) => {
            setDialog(null);
            finish('Tag', r);
          }}
        />
      )}

      {error && <ErrorBanner error={error} onRetry={refetch} />}
      <div className="flex-1 overflow-auto">
        {loading && devices.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading devices"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
              gap: 12,
            }}
          >
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} height={160} style={{ borderRadius: 12 }} />
            ))}
          </div>
        ) : !loading && filtered.length === 0 ? (
          <EmptyState
            icon={IconGrid}
            title={devices.length === 0 ? 'No devices attached' : 'No devices match this filter'}
            note={
              devices.length === 0
                ? 'Start a Node and attach Android or iOS devices or simulators.'
                : 'Clear the filters or change the search.'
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
          <DeviceTable
            devices={sorted}
            selected={selected}
            onToggle={toggleSelect}
            onOpenDevice={onOpenDevice}
          />
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
              gap: 12,
            }}
          >
            {sorted.map((d) => (
              <DeviceCard
                key={d.id}
                d={d}
                selected={selected.has(d.id)}
                onToggle={() => toggleSelect(d.id)}
                onOpenDevice={onOpenDevice}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const NO_NODE = '__none__';

const PAST: Record<string, string> = {
  Reserve: 'Reserved',
  Tag: 'Tagged',
  Block: 'Blocked',
  Unblock: 'Unblocked',
};

/** What a bulk action did: one ok line for the successes, one error line per refused device. */
const BulkResults = ({
  action,
  results,
  onDismiss,
}: {
  action: string;
  results: BulkResult[];
  onDismiss: () => void;
}) => {
  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  return (
    <div
      role="status"
      style={{
        padding: '8px 6px 8px 12px',
        border: '1px solid var(--line)',
        borderRadius: 6,
        display: 'flex',
        gap: 12,
        alignItems: 'flex-start',
        flex: 'none',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 }}>
        {ok.length > 0 && (
          <Status tone="ok" size="sm">
            {PAST[action] ?? action} {ok.length} of {results.length}{' '}
            {results.length === 1 ? 'device' : 'devices'}
            {ok.length <= 3 ? `: ${ok.map((r) => r.label).join(', ')}` : ''}
          </Status>
        )}
        {failed.map((r, i) => (
          <FieldError key={`${r.label}-${i}`}>
            {r.label}: {r.message}
          </FieldError>
        ))}
      </div>
      <Btn variant="ghost" size="sm" onClick={onDismiss}>
        Dismiss
      </Btn>
    </div>
  );
};

/**
 * Adds and removes tags on the selected devices. The Hub's route replaces a device's whole list,
 * so each device's current tags are read first and only the named ones change.
 */
const TagDialog = ({
  devices,
  onClose,
  onDone,
}: {
  devices: { udid: string; name: string; tags: string[] }[];
  onClose: () => void;
  onDone: (results: BulkResult[]) => void;
}) => {
  const [text, setText] = useState('');
  const [remove, setRemove] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const add = [
    ...new Set(
      text
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  // Every tag any selected device has, so one can be taken off all of them at once.
  const present = [...new Set(devices.flatMap((d) => d.tags))].sort();
  const changed = add.length > 0 || remove.size > 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!changed) return;
    setBusy(true);
    const results = await runBulk(
      devices,
      (d) => d.name,
      async (d) => {
        const current = await fetchDeviceTags(d.udid);
        await setDeviceTags(d.udid, [
          ...new Set([...current.filter((t) => !remove.has(t)), ...add]),
        ]);
      },
    );
    onDone(results);
  };

  return (
    <Dialog
      title={`Tags of ${devices.length === 1 ? devices[0].name : `${devices.length} devices`}`}
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn type="submit" variant="primary" size="lg" disabled={busy || !changed}>
            {busy ? 'Saving…' : 'Save tags'}
          </Btn>
        </>
      }
    >
      {present.length > 0 && (
        <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
          <legend style={{ fontSize: 14, lineHeight: '20px', fontWeight: 500, marginBottom: 6 }}>
            Current tags
          </legend>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {present.map((t) => {
              const off = remove.has(t);
              return (
                <button
                  key={t}
                  type="button"
                  aria-pressed={off}
                  onClick={() =>
                    setRemove((r) => {
                      const n = new Set(r);
                      if (off) n.delete(t);
                      else n.add(t);
                      return n;
                    })
                  }
                  title={off ? `Keep ${t}` : `Remove ${t}`}
                  className="inline-flex items-center gap-1 h-6 px-2 rounded border border-line text-xs hover:border-line-strong"
                  style={{
                    color: off ? 'var(--text-faint)' : 'var(--text-secondary)',
                    textDecoration: off ? 'line-through' : undefined,
                  }}
                >
                  {t}
                  <IconX size={12} />
                </button>
              );
            })}
          </div>
          <span
            style={{ display: 'block', marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }}
          >
            {remove.size > 0
              ? `${remove.size} to remove. Select one again to keep it.`
              : 'Select a tag to remove it.'}
          </span>
        </fieldset>
      )}
      <Field label="Add tags" help="Comma-separated. Each device keeps the tags not removed above.">
        <input
          value={text}
          placeholder="e.g. smoke, lab-2"
          onChange={(e) => setText(e.target.value)}
          style={{ ...controlStyle, width: '100%' }}
        />
      </Field>
    </Dialog>
  );
};

/** The list view: one 32px row per device, for a lab too big to scan as cards. */
const DeviceTable = ({
  devices,
  selected,
  onToggle,
  onOpenDevice,
}: {
  devices: DashboardDevice[];
  selected: Set<string>;
  onToggle: (id: string) => void;
  onOpenDevice?: (udid: string) => void;
}) => (
  <div className="rounded-card border border-line bg-raised overflow-x-auto">
    <table className="ds-table">
      <thead>
        <tr>
          <th scope="col" style={{ width: 36 }}>
            <span className="sr-only">Selected</span>
          </th>
          <th scope="col">Device</th>
          <th scope="col">Status</th>
          <th scope="col">Platform</th>
          <th scope="col">Node</th>
          <th scope="col">UDID</th>
          <th scope="col" style={{ textAlign: 'right' }}>
            Battery
          </th>
          <th scope="col">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {devices.map((d) => {
          const note = connectionNote(d);
          return (
            <tr
              key={d.id}
              onClick={() => onToggle(d.id)}
              style={{
                cursor: 'pointer',
                background: selected.has(d.id) ? 'var(--surface-inset)' : undefined,
              }}
            >
              <td>
                <input
                  type="checkbox"
                  checked={selected.has(d.id)}
                  onChange={() => onToggle(d.id)}
                  onClick={(e) => e.stopPropagation()}
                  aria-label={`Select device ${d.name}`}
                  style={{ margin: 0, accentColor: 'var(--text-primary)' }}
                />
              </td>
              <td style={{ color: 'var(--text-primary)', fontWeight: 500, whiteSpace: 'nowrap' }}>
                {d.name}
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                <Status tone={primaryStatus(d).tone} size="sm">
                  {primaryStatus(d).label}
                </Status>
                {note && (
                  <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-muted)' }}>
                    {note.label}
                  </span>
                )}
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Platform os={d.platform} size={12} />
                  {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version}
                </span>
              </td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {d.node_host ? d.node_host.split('.')[0] : '—'}
              </td>
              <td className="mono" style={{ fontSize: 12, whiteSpace: 'nowrap' }} title={d.udid}>
                {d.udid}
              </td>
              <td className="tabnum" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {d.battery != null ? `${d.battery}%` : '—'}
              </td>
              <td style={{ textAlign: 'right', paddingTop: 2, paddingBottom: 2 }}>
                <ControlButton d={d} onOpenDevice={onOpenDevice} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

interface DeviceCardProps {
  d: DashboardDevice;
  selected: boolean;
  onToggle: () => void;
  onOpenDevice?: (udid: string) => void;
}

/** Opens the device on Remote control; only a device its Node can reach can be watched. */
const ControlButton = ({
  d,
  onOpenDevice,
}: {
  d: DashboardDevice;
  onOpenDevice?: (udid: string) => void;
}) =>
  onOpenDevice && d.status !== 'offline' ? (
    <Btn
      variant="outline"
      size="sm"
      onClick={(e) => {
        e.stopPropagation();
        onOpenDevice(d.udid);
      }}
      title={`Open ${d.name} on Remote control`}
    >
      Control
    </Btn>
  ) : null;

/** The connection, under the status, only when it adds something the status does not say. */
const connectionNote = (d: DashboardDevice) =>
  d.state && d.connection && d.connection !== 'CONNECTED' && d.state !== 'AVAILABLE'
    ? connectionState(d.connection)
    : null;

export const DeviceCard = ({ d, selected, onToggle, onOpenDevice }: DeviceCardProps) => {
  const battery = d.battery ?? 0;
  const batteryColor =
    d.battery == null
      ? 'var(--text-muted)'
      : battery < 25
        ? 'var(--state-error)'
        : battery < 50
          ? 'var(--state-warn)'
          : 'var(--text-muted)';
  const thermal = d.thermal ? THERMAL[d.thermal] : undefined;
  const thermalColor =
    thermal?.tone === 'error'
      ? 'var(--state-error)'
      : thermal?.tone === 'warn'
        ? 'var(--state-warn)'
        : 'var(--text-muted)';
  const caption = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' } as const;

  return (
    // A click anywhere selects (a mouse shortcut); the checkbox is the control keyboards and
    // screen readers use, so the card holds no button inside a button.
    <div
      onClick={onToggle}
      className={`rounded-card p-4 cursor-pointer flex flex-col gap-2 border transition-colors duration-150 ease-out ${
        selected ? 'bg-inset border-ink' : 'bg-raised border-line hover:border-line-strong'
      }`}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          aria-label={`Select device ${d.name} · ${primaryStatus(d).label}`}
          style={{ margin: 0, flex: 'none', accentColor: 'var(--text-primary)' }}
        />
        <span
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 14,
            fontWeight: 500,
            color: 'var(--text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {d.name}
        </span>
        <Status tone={primaryStatus(d).tone} size="sm">
          {primaryStatus(d).label}
        </Status>
      </div>
      {(connectionNote(d) || d.identity_conflict) && (
        // A leased phone that is unplugged is still leased: both are said (XEN-101).
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {connectionNote(d) && (
            <Status tone={connectionNote(d)!.tone} size="sm">
              {connectionNote(d)!.label}
            </Status>
          )}
          {d.identity_conflict && (
            // Two Nodes report this udid: neither row is handed out until one stops (XEN-104).
            <Status tone="warn" size="sm">
              Same UDID on another Node
            </Status>
          )}
        </div>
      )}
      <div style={{ ...caption, display: 'flex', alignItems: 'center', gap: 6 }}>
        <Platform os={d.platform} size={12} />
        <span>
          {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version}
        </span>
        <span>·</span>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {d.node_host ? d.node_host.split('.')[0] : 'no Node'}
        </span>
      </div>
      <div
        className="mono"
        title={d.udid}
        style={{ ...caption, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {d.udid}
      </div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', fontSize: 12 }}>
        <span
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          title="Battery"
          className="tabnum"
        >
          <span style={{ color: batteryColor, display: 'inline-flex' }}>
            <IconBattery size={14} />
          </span>
          <span style={{ color: 'var(--text-secondary)' }}>
            {d.battery != null ? `${d.battery}%` : '—'}
          </span>
        </span>
        <span
          style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          title="Thermal state"
        >
          <span style={{ color: thermalColor, display: 'inline-flex' }}>
            <IconThermal size={14} />
          </span>
          <span style={{ color: 'var(--text-secondary)' }}>
            {thermal?.label ?? d.thermal ?? '—'}
          </span>
        </span>
        <span style={{ marginLeft: 'auto' }}>
          <ControlButton d={d} onOpenDevice={onOpenDevice} />
        </span>
      </div>
      {(d.health_warnings ?? []).length > 0 && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {(d.health_warnings ?? []).map((w) => (
            <Status key={w} tone="warn" size="sm">
              {warningLabel(w)}
            </Status>
          ))}
        </div>
      )}
      {d.current_session && (
        <div style={{ ...caption, display: 'flex', gap: 6, alignItems: 'center' }}>
          <span>Session</span>
          <span
            className="mono"
            title={d.current_session}
            style={{ color: 'var(--text-secondary)' }}
          >
            {d.current_session.slice(0, 8)}
          </span>
        </div>
      )}
      {d.reserved_by && (
        <div style={caption}>
          Reserved by <span style={{ color: 'var(--text-secondary)' }}>{d.reserved_by}</span>
          {d.reserved_until && (
            <>
              {' '}
              until{' '}
              <span className="tabnum" style={{ color: 'var(--text-secondary)' }}>
                {new Date(d.reserved_until).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
            </>
          )}
        </div>
      )}
      {(d.tags ?? []).length > 0 && (
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {(d.tags ?? []).map((t) => (
            <Tag key={t}>{t}</Tag>
          ))}
        </div>
      )}
    </div>
  );
};
// =============== NODES SCREEN ===============
// Host resources come from the Node's health samples (docs/adr/0023); uptime is not reported.
const NODE_COLUMNS: { label: string; num?: boolean }[] = [
  { label: 'Status' },
  { label: 'Name' },
  { label: 'Platform' },
  { label: 'Heartbeat' },
  { label: 'Devices', num: true },
  { label: 'Host' },
  { label: 'Agent' },
  { label: 'Protocol', num: true },
  { label: 'Enrolled' },
];

const PLATFORM_NAME: Record<string, string> = {
  macos: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
};
const platformName = (p: string) => PLATFORM_NAME[p.toLowerCase()] ?? p;

const dash = <span style={{ color: 'var(--text-faint)' }}>—</span>;

const NO_PLATFORM = '__none__';

/** CPU load, memory in use and free disk, from the Node's newest sample. */
const HostResources = ({ n }: { n: DashboardNode }) => {
  const h = n.host_health;
  if (!h) return dash;
  const parts = [
    n.cpu != null ? `CPU ${n.cpu}%` : null,
    n.mem != null ? `memory ${n.mem}%` : null,
    h.disk_free_bytes != null ? `${formatBytes(h.disk_free_bytes)} free` : null,
  ].filter(Boolean);
  return (
    <span
      className="tabnum"
      title={`Load ${h.load_1m?.toFixed(2) ?? '?'} on ${h.cpu_count ?? '?'} CPUs; CPU is the 1-minute load per CPU, memory the share in use`}
      style={{ whiteSpace: 'nowrap' }}
    >
      {parts.length ? parts.join(' · ') : dash}
    </span>
  );
};

export const NodesScreen = () => {
  const { can } = useMe();
  const { data: nodes, loading, error, refetch } = useResource(fetchNodes);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [platformFilter, setPlatformFilter] = useState('all');

  const statusOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of nodes) counts.set(n.status, (counts.get(n.status) ?? 0) + 1);
    return [
      ['all', `All · ${nodes.length}`] as FilterPillOption,
      ...[...counts.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, c]): FilterPillOption => [k, `${k.charAt(0).toUpperCase()}${k.slice(1)} · ${c}`]),
    ];
  }, [nodes]);

  const platformOptions = useMemo(() => {
    const platforms = [
      ...new Set(nodes.map((n) => n.platform).filter((p): p is string => !!p)),
    ].sort();
    const opts: FilterPillOption[] = platforms.map((p) => [p, platformName(p)]);
    if (nodes.some((n) => !n.platform)) opts.push([NO_PLATFORM, 'Unknown']);
    return [['all', 'All platforms'] as FilterPillOption, ...opts];
  }, [nodes]);

  const shown = useMemo(
    () =>
      nodes.filter((n) => {
        if (statusFilter !== 'all' && n.status !== statusFilter) return false;
        if (
          platformFilter === NO_PLATFORM
            ? n.platform
            : platformFilter !== 'all' && n.platform !== platformFilter
        )
          return false;
        if (
          q &&
          !`${n.host} ${n.platform ?? ''} ${n.version ?? ''} ${n.id}`
            .toLowerCase()
            .includes(q.toLowerCase())
        )
          return false;
        return true;
      }),
    [nodes, statusFilter, platformFilter, q],
  );

  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
      <PageTitle>Nodes</PageTitle>
      <div className="flex items-center gap-2 flex-wrap flex-none">
        <Input
          placeholder="Filter nodes…"
          icon={<IconSearch size={16} style={{ color: 'var(--text-muted)' }} />}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ width: 260 }}
        />
        <FilterPill
          label="status"
          value={statusFilter}
          setValue={setStatusFilter}
          options={statusOptions}
        />
        <FilterPill
          label="platform"
          value={platformFilter}
          setValue={setPlatformFilter}
          options={platformOptions}
        />
        <span className="ml-auto text-sm text-text-muted tabnum">
          {shown.length === nodes.length
            ? `${nodes.length} nodes`
            : `${shown.length} of ${nodes.length} nodes`}
        </span>
      </div>
      {error && <ErrorBanner error={error} onRetry={refetch} />}
      <div className="bg-raised border border-line rounded-card flex-1 min-h-0 overflow-auto">
        {loading && nodes.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading nodes"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
          >
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        ) : !loading && nodes.length === 0 ? (
          <EmptyState
            icon={IconExternal}
            title="No Nodes enrolled"
            note={
              can('nodes:enroll')
                ? 'Create an enrollment token below, then run the Node installer on the machine the phones are plugged into.'
                : 'An administrator of this organisation enrolls a Node with a single-use enrollment token.'
            }
          />
        ) : shown.length === 0 ? (
          <EmptyState
            icon={IconSearch}
            title="No nodes match this filter"
            note="Clear the filters or change the search."
            action={
              <Btn
                variant="outline"
                size="sm"
                onClick={() => {
                  setQ('');
                  setStatusFilter('all');
                  setPlatformFilter('all');
                }}
              >
                Clear filters
              </Btn>
            }
          />
        ) : (
          <table className="ds-table">
            <thead>
              <tr>
                {NODE_COLUMNS.map((c) => (
                  <th
                    key={c.label}
                    scope="col"
                    className={c.num ? 'num' : undefined}
                    style={stickyTh}
                  >
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((n) => (
                <tr key={n.id}>
                  <td>
                    <StatusBadge status={n.status} size="sm" />
                    {n.status === 'degraded' && (n.degraded_reasons ?? []).length > 0 && (
                      <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>
                        {(n.degraded_reasons ?? []).map(degradedLabel).join(' · ')}
                      </div>
                    )}
                  </td>
                  <td className="mono primary">{n.host}</td>
                  <td>{n.platform ? platformName(n.platform) : dash}</td>
                  <td>
                    {n.status === 'offline' ? (
                      <Status tone="off" size="sm">
                        {n.heartbeat_age < 0 ? (
                          'Never connected'
                        ) : (
                          <span className="tabnum">Last seen {fmtAge(n.heartbeat_age)} ago</span>
                        )}
                      </Status>
                    ) : (
                      <Heartbeat age={n.heartbeat_age} />
                    )}
                  </td>
                  <td className="num">
                    {n.devices_busy != null && n.status !== 'offline' ? (
                      <>
                        <span style={{ color: 'var(--text-primary)' }}>{n.devices_busy}</span>
                        {' / '}
                        {n.device_count}
                      </>
                    ) : (
                      n.device_count
                    )}
                  </td>
                  <td>
                    <HostResources n={n} />
                  </td>
                  <td className="mono">{n.version ?? dash}</td>
                  <td className="num">{n.protocol_version ?? dash}</td>
                  <td>
                    {n.enrolled_at ? (
                      <span className="tabnum">{new Date(n.enrolled_at).toLocaleDateString()}</span>
                    ) : (
                      dash
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <EnrollmentTokens nodes={nodes} />
    </div>
  );
};

interface BarProps {
  pct: number;
  color: string;
}

/** A usage meter from zero with its number beside it; the fill color only marks a threshold. */
export const Bar = ({ pct, color }: BarProps) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 100 }}>
    <div
      aria-hidden="true"
      style={{
        flex: 1,
        height: 4,
        background: 'var(--surface-inset)',
        borderRadius: 2,
        overflow: 'hidden',
      }}
    >
      <div style={{ width: `${pct}%`, height: '100%', background: color }} />
    </div>
    <span
      className="tabnum"
      style={{
        fontSize: 12,
        lineHeight: '16px',
        color: 'var(--text-secondary)',
        width: 32,
        textAlign: 'right',
      }}
    >
      {pct}%
    </span>
  </div>
);

// =============== STUB SCREENS ===============
interface StubScreenProps {
  icon: ComponentType<{ size?: number }>;
  title: string;
  note: string;
  /** Returns to the Overview; without it the button is not shown. */
  onBack?: () => void;
}

export const StubScreen = ({ icon, title, note, onBack }: StubScreenProps) => (
  <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 40 }}>
    <EmptyState
      icon={icon}
      title={title}
      note={note}
      action={
        onBack && (
          <Btn
            variant="outline"
            size="sm"
            onClick={onBack}
            icon={<IconChevRight size={16} style={{ transform: 'rotate(180deg)' }} />}
          >
            Back to Overview
          </Btn>
        )
      }
    />
  </div>
);

// =============== SETTINGS SCREEN ===============
const bodyText = { fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' } as const;
const captionText = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' } as const;

export const SettingsScreen = () => {
  const { me, mode } = useMe();
  // The stored-key panel is for key sign-in only: a cookie session keeps no secret here.
  if (mode !== 'key') {
    return (
      <Page title="Settings">
        <Panel title="Sign-in" subtitle="How this browser talks to the Hub" style={sectionStyle}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={bodyText}>
              {mode === 'cookie'
                ? `Signed in as ${me.email ?? me.actor.id} with a password. The session cookie is HttpOnly; nothing secret is kept in this browser's storage.`
                : 'This Hub has no XENON_API_KEY and runs in open development mode: every request acts as the administrator.'}
            </div>
            <div style={captionText}>
              API keys for scripts and CI are managed under Account (yours) and Organisation (all
              keys, for administrators).
            </div>
            <div>
              <Btn variant="outline" size="sm" onClick={() => void signOut(mode)}>
                {mode === 'open' ? 'Sign in' : 'Sign out'}
              </Btn>
            </div>
          </div>
        </Panel>
      </Page>
    );
  }
  return <StoredKeySettings />;
};

const StoredKeySettings = () => {
  const [showKey, setShowKey] = useState(false);
  const key = getApiKey() ?? '';
  const masked = key ? '•'.repeat(Math.min(32, key.length)) : '(no key stored)';

  const logout = () => {
    setApiKey(null);
    window.location.reload();
  };
  const rotate = () => {
    const next = window.prompt('Paste the new Xenon API key:');
    if (!next) return;
    setApiKey(next.trim());
    window.location.reload();
  };

  return (
    <Page title="Settings">
      <Panel
        title="API key"
        subtitle="Used for /xenon/api requests and Socket.io handshake"
        style={sectionStyle}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <code
              className="mono"
              style={{
                flex: 1,
                minWidth: 0,
                height: 32,
                lineHeight: '30px',
                padding: '0 12px',
                background: 'var(--surface-inset)',
                border: '1px solid var(--line)',
                borderRadius: 6,
                color: 'var(--text-primary)',
                fontSize: 13,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {showKey ? key || '(no key stored)' : masked}
            </code>
            <Btn variant="outline" size="sm" onClick={() => setShowKey((v) => !v)}>
              {showKey ? 'Hide' : 'Reveal'}
            </Btn>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Btn variant="outline" size="sm" onClick={rotate}>
              Rotate
            </Btn>
            <Btn variant="outline" size="sm" onClick={logout}>
              Logout
            </Btn>
          </div>
          <div style={captionText}>
            The key is stored in browser localStorage under{' '}
            <code className="mono">xenon.apiKey</code>. Hub rejects requests with{' '}
            <code className="mono">401</code> when it mismatches the server&rsquo;s{' '}
            <code className="mono">XENON_API_KEY</code>.
          </div>
        </div>
      </Panel>
    </Page>
  );
};

export interface BuildsScreenProps {
  /** Opens the sessions of one build; without it, rows have no open control. */
  onOpenBuild?: (build: DashboardBuild) => void;
}

export const BuildsScreen = ({ onOpenBuild }: BuildsScreenProps = {}) => {
  const { data: builds, loading, error, refetch } = useResource(fetchBuilds);
  const [q, setQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  const statusOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of builds) counts.set(b.status, (counts.get(b.status) ?? 0) + 1);
    return [
      ['all', `All · ${builds.length}`] as FilterPillOption,
      ...[...counts.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, c]): FilterPillOption => [k, `${k.charAt(0).toUpperCase()}${k.slice(1)} · ${c}`]),
    ];
  }, [builds]);

  const shown = useMemo(
    () =>
      builds.filter((b) => {
        if (statusFilter !== 'all' && b.status !== statusFilter) return false;
        if (q && !`${b.name} ${b.id}`.toLowerCase().includes(q.toLowerCase())) return false;
        return true;
      }),
    [builds, statusFilter, q],
  );

  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
      <PageTitle>Builds</PageTitle>
      <div className="flex items-center gap-2 flex-wrap flex-none">
        <Input
          placeholder="Filter builds…"
          icon={<IconSearch size={16} style={{ color: 'var(--text-muted)' }} />}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ width: 260 }}
        />
        <FilterPill
          label="status"
          value={statusFilter}
          setValue={setStatusFilter}
          options={statusOptions}
        />
        <FilterPill
          label="app"
          value="all"
          options={[['all', 'All apps']]}
          disabled
          title="Not available: the Hub's build records carry no app, only a name"
        />
        <span className="ml-auto text-sm text-text-muted tabnum">
          {shown.length === builds.length
            ? `${builds.length} builds`
            : `${shown.length} of ${builds.length} builds`}
        </span>
      </div>
      {error && <ErrorBanner error={error} onRetry={refetch} />}
      <div className="bg-raised border border-line rounded-card flex-1 min-h-0 overflow-auto">
        {loading && builds.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading builds"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
          >
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} height={36} />
            ))}
          </div>
        ) : !loading && builds.length === 0 ? (
          <EmptyState
            icon={IconPlus}
            title="No builds yet"
            note="Builds are created by your CI pipeline. Call POST /xenon/api/builds to register one."
          />
        ) : (
          <>
            {shown.length === 0 && (
              <EmptyState
                icon={IconSearch}
                title="No builds match this filter"
                note="Clear the filter or change the search."
                action={
                  <Btn
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setQ('');
                      setStatusFilter('all');
                    }}
                  >
                    Clear filters
                  </Btn>
                }
              />
            )}
            {shown.map((b, i) => (
              <BuildRow
                key={b.id}
                build={b}
                last={i === shown.length - 1}
                onOpen={onOpenBuild && (() => onOpenBuild(b))}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
};
