// Devices grid, Nodes table, and stub screens for the rest.

import { useState, useMemo } from 'react';
import type { ComponentType } from 'react';

import {
  StatusBadge,
  StatusDot,
  Tag,
  Btn,
  Input,
  Toggle,
  Panel,
  Platform,
  Heartbeat,
  EmptyState,
  ErrorBanner,
  LoadingBar,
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
  IconMore,
  IconApps,
} from '../primitives';
import {
  fetchDevices,
  fetchNodes,
  fetchBuilds,
  fetchWebhooks,
  useResource,
  getApiKey,
  setApiKey,
} from '../api';
import { signOut, useMe } from '../LoginGate';
import type { DashboardDevice } from '../types';
import { FilterPill } from './Sessions';
import { BuildRow } from './Overview';

// =============== DEVICES SCREEN ===============
export const DevicesScreen = () => {
  const [platformFilter, setPlatform] = useState<string>('all');
  const [statusFilter, setStatus] = useState<string>('all');
  const [q, setQ] = useState<string>('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [view, setView] = useState<'grid' | 'list'>('grid');

  const { data: devices, loading, error, refetch } = useResource(fetchDevices);
  const { can } = useMe();

  const filtered = useMemo(
    () =>
      devices.filter((d) => {
        if (platformFilter !== 'all' && d.platform !== platformFilter) return false;
        if (statusFilter !== 'all' && d.status !== statusFilter) return false;
        if (
          q &&
          !`${d.name} ${d.udid} ${d.node_host ?? ''}`.toLowerCase().includes(q.toLowerCase())
        )
          return false;
        return true;
      }),
    [devices, platformFilter, statusFilter, q],
  );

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

  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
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
        <FilterPill
          label="status"
          value={statusFilter}
          setValue={setStatus}
          options={[
            ['all', `All · ${counts.all}`],
            ['free', `Available · ${counts.free}`],
            ['busy', `Busy · ${counts.busy}`],
            ['offline', `Offline · ${counts.offline}`],
            ['reserved', `Reserved · ${counts.reserved}`],
            ['blocked', `Blocked · ${counts.blocked}`],
          ]}
        />
        <FilterPill label="Node" value="all" options={[['all', 'All Nodes']]} />
        <FilterPill label="tags" value="all" options={[['all', 'Any tag']]} />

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
          {can('reservations:own') && (
            <Btn variant="outline" size="sm" icon={<IconReserve size={14} />}>
              Reserve
            </Btn>
          )}
          {can('devices:maintain') && (
            <>
              <Btn variant="outline" size="sm">
                Tag
              </Btn>
              <Btn variant="outline" size="sm">
                Block
              </Btn>
              <Btn variant="outline" size="sm">
                Unblock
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

      {error && <ErrorBanner error={error} onRetry={refetch} />}
      <div className="flex-1 overflow-auto">
        {loading && devices.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading devices"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
              gap: 16,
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
                <Btn
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setPlatform('all');
                    setStatus('all');
                    setQ('');
                  }}
                >
                  Clear filters
                </Btn>
              )
            }
          />
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
              gap: 16,
            }}
          >
            {filtered.map((d) => (
              <DeviceCard
                key={d.id}
                d={d}
                selected={selected.has(d.id)}
                onToggle={() => toggleSelect(d.id)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

interface DeviceCardProps {
  d: DashboardDevice;
  selected: boolean;
  onToggle: () => void;
}

export const DeviceCard = ({ d, selected, onToggle }: DeviceCardProps) => {
  const battery = d.battery ?? 0;
  const batteryColor =
    d.battery == null
      ? 'var(--text-muted)'
      : battery < 25
        ? 'var(--state-error)'
        : battery < 50
          ? 'var(--state-warn)'
          : 'var(--text-muted)';
  const thermalColor =
    d.thermal === 'serious'
      ? 'var(--state-error)'
      : d.thermal === 'fair'
        ? 'var(--state-warn)'
        : 'var(--text-muted)';
  const caption = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' } as const;

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`${selected ? 'Deselect' : 'Select'} device ${d.name} · ${d.status}`}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onToggle();
        }
      }}
      className={`rounded-card p-4 cursor-pointer flex flex-col gap-2 border transition-colors duration-150 ease-out ${
        selected ? 'bg-inset border-ink' : 'bg-raised border-line hover:border-line-strong'
      }`}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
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
        <StatusBadge status={d.status} size="sm" />
      </div>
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
          <span style={{ color: 'var(--text-secondary)' }}>{d.thermal ?? '—'}</span>
        </span>
      </div>
      {d.current_session && (
        <div style={{ ...caption, display: 'flex', gap: 6, alignItems: 'center' }}>
          <span>Session</span>
          <span className="mono" style={{ color: 'var(--text-secondary)' }}>
            sess_{d.current_session.slice(5, 15)}
          </span>
          <IconExternal size={12} style={{ marginLeft: 'auto' }} />
        </div>
      )}
      {d.reserved_by && (
        <div style={caption}>
          Reserved by <span style={{ color: 'var(--text-secondary)' }}>{d.reserved_by}</span>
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
export const NodesScreen = () => {
  const { data: nodes, loading, error, refetch } = useResource(fetchNodes);
  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 space-y-4">
      <div className="bg-card border border-border-subtle rounded-xl p-4 flex items-center gap-3 flex-wrap">
        <Input
          placeholder="Filter nodes…"
          icon={<IconSearch size={12} style={{ color: 'var(--fg-3)' }} />}
          style={{ width: 260 }}
        />
        <FilterPill label="status" value="all" options={[['all', 'All']]} />
        <FilterPill label="region" value="all" options={[['all', 'All regions']]} />
        <span className="ml-auto text-xs text-text-muted tabnum">{nodes.length} nodes</span>
      </div>
      <LoadingBar active={loading} />
      {error && <ErrorBanner error={error} onRetry={refetch} />}
      <div className="bg-card border border-border-subtle rounded-xl flex-1 min-h-0 overflow-auto">
        {!loading && nodes.length === 0 ? (
          <EmptyState
            icon={IconExternal}
            title="No nodes connected"
            note="Set XENON_HUB_URL and XENON_NODE_TOKEN on a @xenon/node process to register it here."
          />
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
            <thead>
              <tr
                style={{
                  position: 'sticky',
                  top: 0,
                  background: 'var(--bg-0)',
                  borderBottom: '1px solid var(--line-2)',
                }}
              >
                {[
                  'Status',
                  'Host',
                  'Region',
                  'Heartbeat',
                  'Devices',
                  'CPU',
                  'Memory',
                  'Uptime',
                  'Version',
                ].map((h) => (
                  <th
                    key={h}
                    style={{
                      textAlign: 'left',
                      padding: '8px 12px',
                      fontSize: 10,
                      color: 'var(--fg-3)',
                      textTransform: 'uppercase',
                      letterSpacing: '.08em',
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {nodes.map((n) => (
                <tr
                  key={n.id}
                  style={{
                    borderBottom: '1px solid var(--line-1)',
                    cursor: 'pointer',
                    background: n.status === 'offline' ? 'var(--fail-bg)44' : 'transparent',
                  }}
                >
                  <td style={{ padding: '8px 12px' }}>
                    <StatusBadge status={n.status} size="sm" />
                  </td>
                  <td
                    style={{
                      padding: '8px 12px',
                      fontFamily: 'var(--font-mono)',
                      color: 'var(--fg-0)',
                    }}
                  >
                    {n.host}
                  </td>
                  <td
                    style={{
                      padding: '8px 12px',
                      color: 'var(--fg-2)',
                      textTransform: 'uppercase',
                      fontSize: 10,
                    }}
                  >
                    {n.region ?? '—'}
                  </td>
                  <td style={{ padding: '8px 12px' }}>
                    {n.status === 'offline' ? (
                      <span style={{ color: 'var(--fail)', fontSize: 11 }}>
                        {n.heartbeat_age}s lost
                      </span>
                    ) : (
                      <Heartbeat age={n.heartbeat_age} />
                    )}
                  </td>
                  <td style={{ padding: '8px 12px' }}>
                    <span className="tabnum" style={{ color: 'var(--fg-0)' }}>
                      {n.status === 'offline' ? (
                        '—'
                      ) : n.devices_busy != null ? (
                        <>
                          <span style={{ color: 'var(--run)' }}>{n.devices_busy}</span> /{' '}
                          {n.device_count}
                        </>
                      ) : (
                        n.device_count
                      )}
                    </span>
                  </td>
                  <td style={{ padding: '8px 12px' }}>
                    {n.status !== 'offline' && n.cpu != null ? (
                      <Bar
                        pct={n.cpu}
                        color={
                          n.cpu > 80 ? 'var(--fail)' : n.cpu > 60 ? 'var(--warn)' : 'var(--ok)'
                        }
                      />
                    ) : (
                      <span style={{ color: 'var(--fg-3)' }}>—</span>
                    )}
                  </td>
                  <td style={{ padding: '8px 12px' }}>
                    {n.status !== 'offline' && n.mem != null ? (
                      <Bar pct={n.mem} color={n.mem > 80 ? 'var(--fail)' : 'var(--run)'} />
                    ) : (
                      <span style={{ color: 'var(--fg-3)' }}>—</span>
                    )}
                  </td>
                  <td style={{ padding: '8px 12px' }} className="tabnum">
                    {n.status === 'offline' || n.uptime_hr == null ? (
                      <span style={{ color: 'var(--fg-3)' }}>—</span>
                    ) : n.uptime_hr < 24 ? (
                      `${n.uptime_hr}h`
                    ) : (
                      `${(n.uptime_hr / 24).toFixed(1)}d`
                    )}
                  </td>
                  <td style={{ padding: '8px 12px', color: 'var(--fg-2)' }} className="tabnum">
                    {n.version ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

interface BarProps {
  pct: number;
  color: string;
}

export const Bar = ({ pct, color }: BarProps) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 100 }}>
    <div
      style={{ flex: 1, height: 4, background: 'var(--bg-3)', borderRadius: 2, overflow: 'hidden' }}
    >
      <div style={{ width: `${pct}%`, height: '100%', background: color }} />
    </div>
    <span
      className="tabnum"
      style={{ fontSize: 10.5, color: 'var(--fg-1)', width: 30, textAlign: 'right' }}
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
}

export const StubScreen = ({ icon: Ic, title, note }: StubScreenProps) => (
  <div
    style={{
      flex: 1,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      flexDirection: 'column',
      gap: 14,
      padding: 40,
      color: 'var(--fg-2)',
    }}
  >
    <div
      style={{
        width: 64,
        height: 64,
        borderRadius: 12,
        background: 'var(--bg-1)',
        border: '1px solid var(--line-2)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--acc-500)',
      }}
    >
      <Ic size={28} />
    </div>
    <div style={{ textAlign: 'center' }}>
      <div style={{ fontSize: 14, color: 'var(--fg-0)', fontWeight: 500 }}>{title}</div>
      <div style={{ fontSize: 11, color: 'var(--fg-3)', marginTop: 4 }}>{note}</div>
    </div>
    <Btn
      variant="outline"
      size="sm"
      icon={<IconChevRight size={12} style={{ transform: 'rotate(180deg)' }} />}
    >
      Back to Overview
    </Btn>
  </div>
);

// =============== SETTINGS SCREEN ===============
export const SettingsScreen = () => {
  const { me, mode } = useMe();
  // The stored-key panel is for key sign-in only: a cookie session keeps no secret here.
  if (mode !== 'key') {
    return (
      <div style={{ flex: 1, overflow: 'auto', padding: 24 }}>
        <Panel title="Sign-in" subtitle="How this browser talks to the Hub">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}>
            <div style={{ fontSize: 12.5, color: 'var(--fg-1)' }}>
              {mode === 'cookie'
                ? `Signed in as ${me.email ?? me.actor.id} with a password. The session cookie is HttpOnly; nothing secret is kept in this browser's storage.`
                : 'This Hub has no XENON_API_KEY and runs in open development mode: every request acts as the administrator.'}
            </div>
            <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>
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
      </div>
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
    <div style={{ flex: 1, overflow: 'auto', padding: 24 }}>
      <Panel title="API key" subtitle="Used for /xenon/api requests and Socket.io handshake">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <code
              style={{
                flex: 1,
                padding: '8px 10px',
                background: 'var(--bg-2-solid)',
                border: '1px solid var(--line-1)',
                borderRadius: 5,
                color: 'var(--fg-0)',
                fontSize: 12,
                fontFamily: 'var(--font-mono)',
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
          <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>
            The key is stored in browser localStorage under <code>xenon.apiKey</code>. Hub rejects
            requests with <code>401</code> when it mismatches the server&rsquo;s{' '}
            <code>XENON_API_KEY</code>.
          </div>
        </div>
      </Panel>
    </div>
  );
};

export const BuildsScreen = () => {
  const { data: builds, loading, error, refetch } = useResource(fetchBuilds);
  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 space-y-4">
      <div className="bg-card border border-border-subtle rounded-xl p-4 flex items-center gap-3 flex-wrap">
        <Input
          placeholder="Filter builds…"
          icon={<IconSearch size={12} style={{ color: 'var(--fg-3)' }} />}
          style={{ width: 260 }}
        />
        <FilterPill label="status" value="all" options={[['all', 'All']]} />
        <FilterPill label="app" value="all" options={[['all', 'All apps']]} />
        <span className="ml-auto text-xs text-text-muted tabnum">{builds.length} builds</span>
      </div>
      <LoadingBar active={loading} />
      {error && <ErrorBanner error={error} onRetry={refetch} />}
      <div className="bg-card border border-border-subtle rounded-xl flex-1 min-h-0 overflow-auto">
        {!loading && builds.length === 0 ? (
          <EmptyState
            icon={IconPlus}
            title="No builds yet"
            note="Builds are created by your CI pipeline. Call POST /xenon/api/builds to register one."
          />
        ) : (
          builds.map((b, i) => <BuildRow key={b.id} build={b} last={i === builds.length - 1} />)
        )}
      </div>
    </div>
  );
};

interface WebhookDelivery {
  ok: boolean;
  ev: string;
  url: string;
  ts: string;
  dur: number;
  code: number;
}

export const WebhooksScreen = () => {
  const { data: webhooks, loading, error, refetch } = useResource(fetchWebhooks);
  const totalDeliveries = webhooks.reduce((n, w) => n + (w.ok_24h ?? 0) + (w.fail_24h ?? 0), 0);
  const deliveries: WebhookDelivery[] = [
    { ok: true, ev: 'session_stopped', url: 'hooks.slack.com', ts: '2s', dur: 124, code: 200 },
    { ok: true, ev: 'healing_success', url: 'hooks.slack.com', ts: '14s', dur: 88, code: 200 },
    { ok: false, ev: 'node_disconnected', url: 'pagerduty', ts: '47s', dur: 5000, code: 504 },
    { ok: true, ev: 'session_stopped', url: 'hooks.slack.com', ts: '1m', dur: 92, code: 200 },
    { ok: true, ev: 'build_completed', url: 'ci.acme.corp', ts: '4m', dur: 220, code: 200 },
  ];

  return (
    <div className="scroll" style={{ flex: 1, overflow: 'auto', padding: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 14 }}>
        <div>
          <div style={{ fontSize: 13, color: 'var(--fg-0)', fontWeight: 500 }}>Webhooks</div>
          <div style={{ fontSize: 11, color: 'var(--fg-3)' }}>
            {webhooks.length} configured · {totalDeliveries.toLocaleString()} deliveries in last 24h
          </div>
        </div>
        <Btn
          variant="primary"
          size="sm"
          icon={<IconPlus size={12} />}
          style={{ marginLeft: 'auto' }}
        >
          New webhook
        </Btn>
      </div>

      <LoadingBar active={loading} />
      {error && <ErrorBanner error={error} onRetry={refetch} />}
      {!loading && webhooks.length === 0 ? (
        <div
          style={{
            background: 'var(--bg-1)',
            border: '1px solid var(--line-1)',
            borderRadius: 6,
          }}
        >
          <EmptyState
            icon={IconPlus}
            title="No webhooks configured"
            note="Register a webhook via POST /xenon/api/webhooks to receive session, node, and healing events."
          />
        </div>
      ) : (
        <div
          style={{
            background: 'var(--bg-1)',
            border: '1px solid var(--line-1)',
            borderRadius: 6,
            overflow: 'hidden',
          }}
        >
          {webhooks.map((w, i) => (
            <div
              key={w.id}
              style={{
                padding: 12,
                borderBottom: i === webhooks.length - 1 ? 'none' : '1px solid var(--line-1)',
                display: 'grid',
                gridTemplateColumns: '1fr auto auto auto',
                gap: 16,
                alignItems: 'center',
              }}
            >
              <div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4 }}>
                  <StatusDot
                    color={w.active ? 'var(--ok)' : 'var(--off)'}
                    size={6}
                    pulse={w.active}
                  />
                  <span
                    style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5, color: 'var(--fg-0)' }}
                  >
                    {w.url}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {w.events.map((e) => (
                    <Tag key={e} tone={e === '*' ? 'accent' : 'default'}>
                      {e}
                    </Tag>
                  ))}
                </div>
              </div>
              <div style={{ fontSize: 10.5, color: 'var(--fg-2)', textAlign: 'right' }}>
                <div>
                  <span style={{ color: 'var(--ok)' }}>{w.ok_24h}</span> ok
                </div>
                <div>
                  <span style={{ color: 'var(--fail)' }}>{w.fail_24h}</span> fail
                </div>
              </div>
              <Toggle checked={w.active} onChange={() => {}} />
              <button style={{ color: 'var(--fg-3)' }} aria-label="More actions">
                <IconMore size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Recent deliveries */}
      <div style={{ marginTop: 18 }}>
        <Panel title="Recent deliveries" noPad>
          {deliveries.map((d, i) => (
            <div
              key={i}
              style={{
                padding: '8px 12px',
                borderBottom: i === deliveries.length - 1 ? 'none' : '1px solid var(--line-1)',
                display: 'grid',
                gridTemplateColumns: 'auto 160px 1fr auto auto auto',
                gap: 12,
                alignItems: 'center',
                fontSize: 11,
                fontFamily: 'var(--font-mono)',
              }}
            >
              <StatusDot color={d.ok ? 'var(--ok)' : 'var(--fail)'} size={6} />
              <span style={{ color: 'var(--acc-400)' }}>{d.ev}</span>
              <span style={{ color: 'var(--fg-1)' }}>→ {d.url}</span>
              <span className="tabnum" style={{ color: d.ok ? 'var(--ok)' : 'var(--fail)' }}>
                {d.code}
              </span>
              <span
                className="tabnum"
                style={{ color: 'var(--fg-3)', width: 50, textAlign: 'right' }}
              >
                {d.dur}ms
              </span>
              <span
                className="tabnum"
                style={{ color: 'var(--fg-3)', width: 40, textAlign: 'right' }}
              >
                {d.ts}
              </span>
            </div>
          ))}
        </Panel>
      </div>
    </div>
  );
};
