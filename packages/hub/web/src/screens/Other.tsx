// Devices grid, Nodes table, and stub screens for the rest.

import { useState, useMemo } from 'react';
import type { ComponentType } from 'react';

import {
  Status,
  StatusBadge,
  Tag,
  Btn,
  Input,
  Toggle,
  Panel,
  Platform,
  Heartbeat,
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
  IconMore,
} from '../primitives';
import type { StateTone } from '../primitives';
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
import { FilterPill, PageTitle, stickyTh } from './Sessions';
import { Page, sectionStyle } from './Account';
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
const NODE_COLUMNS: { label: string; num?: boolean }[] = [
  { label: 'Status' },
  { label: 'Host' },
  { label: 'Region' },
  { label: 'Heartbeat' },
  { label: 'Devices', num: true },
  { label: 'CPU', num: true },
  { label: 'Memory', num: true },
  { label: 'Uptime', num: true },
  { label: 'Version' },
];

const dash = <span style={{ color: 'var(--text-faint)' }}>—</span>;

export const NodesScreen = () => {
  const { data: nodes, loading, error, refetch } = useResource(fetchNodes);
  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
      <PageTitle>Nodes</PageTitle>
      <div className="flex items-center gap-2 flex-wrap flex-none">
        <Input
          placeholder="Filter nodes…"
          icon={<IconSearch size={16} style={{ color: 'var(--text-muted)' }} />}
          style={{ width: 260 }}
        />
        <FilterPill label="status" value="all" options={[['all', 'All']]} />
        <FilterPill label="region" value="all" options={[['all', 'All regions']]} />
        <span className="ml-auto text-sm text-text-muted tabnum">{nodes.length} nodes</span>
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
            title="No nodes connected"
            note="Set XENON_HUB_URL and XENON_NODE_TOKEN on a @xenon/node process to register it here."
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
              {nodes.map((n) => (
                <tr key={n.id}>
                  <td>
                    <StatusBadge status={n.status} size="sm" />
                  </td>
                  <td className="mono primary">{n.host}</td>
                  <td className="mono">{n.region ?? '—'}</td>
                  <td>
                    {n.status === 'offline' ? (
                      <Status tone="error" size="sm">
                        <span className="tabnum">{n.heartbeat_age}s lost</span>
                      </Status>
                    ) : (
                      <Heartbeat age={n.heartbeat_age} />
                    )}
                  </td>
                  <td className="num">
                    {n.status === 'offline' ? (
                      dash
                    ) : n.devices_busy != null ? (
                      <>
                        <span style={{ color: 'var(--text-primary)' }}>{n.devices_busy}</span>
                        {' / '}
                        {n.device_count}
                      </>
                    ) : (
                      n.device_count
                    )}
                  </td>
                  <td className="num">
                    {n.status !== 'offline' && n.cpu != null ? (
                      <Bar
                        pct={n.cpu}
                        color={
                          n.cpu > 80
                            ? 'var(--state-error)'
                            : n.cpu > 60
                              ? 'var(--state-warn)'
                              : 'var(--text-muted)'
                        }
                      />
                    ) : (
                      dash
                    )}
                  </td>
                  <td className="num">
                    {n.status !== 'offline' && n.mem != null ? (
                      <Bar
                        pct={n.mem}
                        color={n.mem > 80 ? 'var(--state-error)' : 'var(--text-muted)'}
                      />
                    ) : (
                      dash
                    )}
                  </td>
                  <td className="num">
                    {n.status === 'offline' || n.uptime_hr == null
                      ? dash
                      : n.uptime_hr < 24
                        ? `${n.uptime_hr}h`
                        : `${(n.uptime_hr / 24).toFixed(1)}d`}
                  </td>
                  <td className="mono">{n.version ?? '—'}</td>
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
}

export const StubScreen = ({ icon, title, note }: StubScreenProps) => (
  <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 40 }}>
    <EmptyState
      icon={icon}
      title={title}
      note={note}
      action={
        <Btn
          variant="outline"
          size="sm"
          icon={<IconChevRight size={16} style={{ transform: 'rotate(180deg)' }} />}
        >
          Back to Overview
        </Btn>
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

export const BuildsScreen = () => {
  const { data: builds, loading, error, refetch } = useResource(fetchBuilds);
  return (
    <div className="flex-1 flex flex-col min-h-0 p-6 gap-4">
      <PageTitle>Builds</PageTitle>
      <div className="flex items-center gap-2 flex-wrap flex-none">
        <Input
          placeholder="Filter builds…"
          icon={<IconSearch size={16} style={{ color: 'var(--text-muted)' }} />}
          style={{ width: 260 }}
        />
        <FilterPill label="status" value="all" options={[['all', 'All']]} />
        <FilterPill label="app" value="all" options={[['all', 'All apps']]} />
        <span className="ml-auto text-sm text-text-muted tabnum">{builds.length} builds</span>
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
          builds.map((b, i) => <BuildRow key={b.id} build={b} last={i === builds.length - 1} />)
        )}
      </div>
    </div>
  );
};

/** A delivery count; the state dot only appears once there is something to count. */
const DeliveryCount = ({
  n,
  tone,
  word,
}: {
  n: number | null | undefined;
  tone: StateTone;
  word: string;
}) =>
  n ? (
    <Status tone={tone} size="sm">
      {n} {word}
    </Status>
  ) : (
    <span style={captionText}>
      {n ?? 0} {word}
    </span>
  );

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
    <Page
      title="Webhooks"
      subtitle={`${webhooks.length} configured · ${totalDeliveries.toLocaleString()} deliveries in last 24h`}
    >
      {error && <ErrorBanner error={error} onRetry={refetch} />}
      <Panel
        title="Endpoints"
        style={sectionStyle}
        noPad
        right={
          <Btn variant="primary" size="sm" icon={<IconPlus size={16} />}>
            New webhook
          </Btn>
        }
      >
        {loading && webhooks.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading webhooks"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}
          >
            {[0, 1].map((i) => (
              <Skeleton key={i} height={40} />
            ))}
          </div>
        ) : !loading && webhooks.length === 0 ? (
          <EmptyState
            icon={IconPlus}
            title="No webhooks configured"
            note="Register a webhook via POST /xenon/api/webhooks to receive session, node, and healing events."
          />
        ) : (
          webhooks.map((w, i) => (
            <div
              key={w.id}
              style={{
                padding: '12px 20px',
                borderBottom: i === webhooks.length - 1 ? 'none' : '1px solid var(--line)',
                display: 'grid',
                gridTemplateColumns: '1fr auto auto auto',
                gap: 16,
                alignItems: 'center',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', marginBottom: 6 }}>
                  <span
                    className="mono"
                    style={{
                      fontSize: 13,
                      lineHeight: '20px',
                      color: 'var(--text-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {w.url}
                  </span>
                  <Status tone={w.active ? 'ok' : 'off'} size="sm">
                    {w.active ? 'Active' : 'Paused'}
                  </Status>
                </div>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {w.events.map((e) => (
                    <Tag key={e} style={{ fontFamily: 'var(--font-mono)' }}>
                      {e}
                    </Tag>
                  ))}
                </div>
              </div>
              <div
                className="tabnum"
                style={{ display: 'flex', flexDirection: 'column', gap: 2, alignItems: 'flex-end' }}
              >
                <DeliveryCount n={w.ok_24h} tone="ok" word="ok" />
                <DeliveryCount n={w.fail_24h} tone="error" word="failed" />
              </div>
              <Toggle
                checked={w.active}
                onChange={() => {}}
                label={<span className="sr-only">Active</span>}
              />
              <Btn variant="ghost" size="sm" title="More actions" icon={<IconMore size={16} />} />
            </div>
          ))
        )}
      </Panel>

      <Panel title="Recent deliveries" style={sectionStyle} noPad>
        <table className="ds-table">
          <thead>
            <tr>
              <th scope="col">Result</th>
              <th scope="col">Event</th>
              <th scope="col">Target</th>
              <th scope="col" className="num">
                Duration
              </th>
              <th scope="col" className="num">
                When
              </th>
            </tr>
          </thead>
          <tbody>
            {deliveries.map((d, i) => (
              <tr key={i}>
                <td>
                  <Status tone={d.ok ? 'ok' : 'error'} size="sm">
                    <span className="tabnum">{d.code}</span> {d.ok ? 'Delivered' : 'Failed'}
                  </Status>
                </td>
                <td className="mono primary">{d.ev}</td>
                <td className="mono">{d.url}</td>
                <td className="num">{d.dur}ms</td>
                <td className="num">{d.ts}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </Page>
  );
};
