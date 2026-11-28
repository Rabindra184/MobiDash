// Nodes table, and stub screens for the rest. (The Devices page is Devices.tsx.)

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

const PAST: Record<string, string> = {
  Reserve: 'Reserved',
  Tag: 'Tagged',
  Block: 'Blocked',
  Unblock: 'Unblocked',
};

/** What a bulk action did: one ok line for the successes, one error line per refused device. */
export const BulkResults = ({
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
export const TagDialog = ({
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
