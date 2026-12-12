// The Nodes page in the Control Room layout: how many Nodes are reachable, which need a look, the
// inventory with each host's load, a drawer for one Node, and the enrollment tokens. Every figure
// is the Hub's; what a Node does not report (uptime, an address, an update) is not drawn.

import { useEffect, useMemo, useState } from 'react';
import { Apple, Monitor } from 'lucide-react';
import {
  Btn,
  EmptyState,
  ErrorBanner,
  IconChevRight,
  IconExternal,
  IconPlus,
  IconSearch,
  Input,
  Panel,
  STATE_COLOR,
  Skeleton,
  Status,
  StatusDot,
  fmtAge,
  useEscapeToClose,
} from '../primitives';
import type { StateTone } from '../primitives';
import { fetchDevices, fetchNodes, useResource } from '../api';
import { useMe } from '../LoginGate';
import type { DashboardDevice, DashboardNode } from '../types';
import { degradedLabel } from '../health';
import { needsAttention } from '../nodeModel';
import { formatBytes } from '../format';
import { Page, sectionStyle } from './Account';
import { EnrollmentTokens } from './NodeEnrollment';
import { NodeMaintenance, maintenanceLabel } from './NodeMaintenance';
import { primaryStatus } from './Devices';

type NodeStatus = DashboardNode['status'];
const STATUSES: NodeStatus[] = ['healthy', 'degraded', 'offline'];
const TONE: Record<NodeStatus, { tone: StateTone; label: string }> = {
  healthy: { tone: 'ok', label: 'Healthy' },
  degraded: { tone: 'warn', label: 'Degraded' },
  offline: { tone: 'off', label: 'Offline' },
};

const PLATFORM_NAME: Record<string, string> = {
  macos: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
};
const platformName = (p: string) => PLATFORM_NAME[p.toLowerCase()] ?? p;
const NO_PLATFORM = '__none__';

/** What to do about a Node that needs a look, from the reason the Hub gave. */
const ADVICE: Record<string, string> = {
  host_disk_low: 'Free space on the host',
  host_memory_low: 'Close memory-heavy apps on the host, or add memory',
  host_overloaded: 'Find what is loading the host',
  health_stale: 'Check that the Node agent is running',
};

const seenText = (n: DashboardNode) =>
  n.heartbeat_age < 0 ? 'Never connected' : `Last seen ${fmtAge(n.heartbeat_age)} ago`;

/** Numeric parts of a version, to tell which is newer ("0.9.10" is past "0.9.4"). */
const versionParts = (v: string) => v.split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
const newer = (a: string, b: string) => {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
};

const PlatformGlyph = ({ platform }: { platform?: string | null }) => (
  <span className="grid h-8 w-8 flex-none place-items-center rounded-control border border-line bg-canvas text-text-secondary">
    {platform?.toLowerCase() === 'macos' ? (
      <Apple size={16} strokeWidth={1.75} aria-hidden="true" />
    ) : (
      <Monitor size={16} strokeWidth={1.75} aria-hidden="true" />
    )}
  </span>
);

/** A usage meter with its number; the fill only turns amber past a threshold. */
const Meter = ({ pct, hot }: { pct: number | null; hot?: boolean }) =>
  pct === null ? (
    <span className="text-text-muted">—</span>
  ) : (
    <span className="flex items-center gap-2">
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-inset" aria-hidden="true">
        <span
          className="block h-full rounded-full"
          style={{
            width: `${Math.min(100, pct)}%`,
            background: hot ? 'var(--state-warn)' : 'var(--line-strong)',
          }}
        />
      </span>
      <span
        className="tabnum w-9 text-xs"
        style={{
          color: hot ? 'var(--state-warn-text)' : 'var(--text-secondary)',
          fontWeight: hot ? 500 : 400,
        }}
      >
        {pct}%
      </span>
    </span>
  );

const diskPct = (n: DashboardNode): number | null => {
  const h = n.host_health;
  return h?.disk_total_bytes && h.disk_free_bytes != null
    ? Math.round((1 - h.disk_free_bytes / h.disk_total_bytes) * 100)
    : null;
};

export const NodesScreen = () => {
  const { can } = useMe();
  const { data: nodes, loading, error, refetch } = useResource(fetchNodes);
  const { data: devices } = useResource(fetchDevices);
  const [tab, setTab] = useState<'all' | NodeStatus>('all');
  const [platform, setPlatform] = useState('all');
  const [q, setQ] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  // Counts up each time "Enroll a Node" is pressed: the token list opens its dialog on a change.
  const [enrollSignal, setEnrollSignal] = useState(0);

  const count = (s: 'all' | NodeStatus) =>
    s === 'all' ? nodes.length : nodes.filter((n) => n.status === s).length;
  const live = nodes.filter((n) => n.status !== 'offline');
  const busy = live.reduce((a, n) => a + (n.devices_busy ?? 0), 0);
  const liveDevices = live.reduce((a, n) => a + n.device_count, 0);
  const unreachable = nodes.reduce((a, n) => a + (n.status === 'offline' ? n.device_count : 0), 0);
  const avg = (key: 'cpu' | 'mem') => {
    const v = live.map((n) => n[key]).filter((x): x is number => x != null);
    return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
  };
  const versions = nodes.map((n) => n.version).filter((v): v is string => !!v);
  const newest = versions.reduce<string | null>(
    (a, v) => (a === null || newer(v, a) ? v : a),
    null,
  );
  const onNewest = newest ? versions.filter((v) => v === newest).length : 0;
  const attention = nodes
    .filter(needsAttention)
    .sort((a, b) => Number(a.status === 'offline') - Number(b.status === 'offline'));

  const platformOptions = useMemo(() => {
    const ps = [...new Set(nodes.map((n) => n.platform).filter((p): p is string => !!p))].sort();
    const opts: [string, string][] = ps.map((p) => [p, platformName(p)]);
    if (nodes.some((n) => !n.platform)) opts.push([NO_PLATFORM, 'Unknown']);
    return opts;
  }, [nodes]);

  const rows = nodes.filter((n) => {
    if (tab !== 'all' && n.status !== tab) return false;
    if (platform === NO_PLATFORM ? n.platform : platform !== 'all' && n.platform !== platform)
      return false;
    return (
      !q ||
      `${n.host} ${n.platform ?? ''} ${n.version ?? ''} ${n.id}`
        .toLowerCase()
        .includes(q.toLowerCase())
    );
  });
  const open = nodes.find((n) => n.id === openId) ?? null;

  return (
    <Page
      title="Nodes"
      subtitle={`The machines your phones are plugged into. ${live.length} of ${nodes.length} ${nodes.length === 1 ? 'is' : 'are'} reachable.`}
      right={
        can('nodes:enroll') ? (
          <Btn
            variant="primary"
            size="md"
            icon={<IconPlus size={16} />}
            onClick={() => setEnrollSignal((n) => n + 1)}
          >
            Enroll a Node
          </Btn>
        ) : undefined
      }
    >
      {error && <ErrorBanner error={error} onRetry={refetch} />}

      <section
        aria-label="Fleet"
        className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] overflow-hidden rounded-card border border-line bg-raised"
        style={sectionStyle}
      >
        <div className="flex min-w-0 flex-col p-5">
          {loading && nodes.length === 0 ? (
            <Skeleton height={160} />
          ) : (
            <>
              <div className="text-sm leading-5 font-medium text-text-secondary">
                Nodes reachable
              </div>
              <div className="mt-2 flex items-baseline gap-2.5">
                <span className="tabnum text-[40px] leading-none font-semibold tracking-[-1.2px]">
                  {live.length}
                </span>
                <span className="tabnum text-[15px] text-text-muted">of {nodes.length}</span>
              </div>
              <div
                className="mt-5 flex h-2 gap-[3px]"
                role="img"
                aria-label={STATUSES.map((s) => `${TONE[s].label} ${count(s)}`).join(', ')}
              >
                {STATUSES.map(
                  (s) =>
                    count(s) > 0 && (
                      <span
                        key={s}
                        className="rounded-full"
                        style={{ flex: count(s), background: STATE_COLOR[TONE[s].tone] }}
                      />
                    ),
                )}
              </div>
              <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
                {STATUSES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setTab(s)}
                    className="flex items-center gap-1.5 text-[13px] text-text-secondary transition-colors duration-150 ease-out hover:text-ink"
                  >
                    <StatusDot color={STATE_COLOR[TONE[s].tone]} size={8} />
                    {TONE[s].label}
                    <span className="tabnum font-semibold text-ink">{count(s)}</span>
                  </button>
                ))}
              </div>
              <dl className="m-0 mt-5 grid grid-cols-2 gap-x-6 gap-y-4 border-t border-line pt-4 sm:grid-cols-4">
                {(
                  [
                    [
                      'Devices busy',
                      `${busy} / ${liveDevices}`,
                      unreachable > 0 ? `${unreachable} unreachable` : 'all reachable',
                    ],
                    [
                      'Avg. CPU',
                      avg('cpu') === null ? '—' : `${avg('cpu')}%`,
                      'across reachable Nodes',
                    ],
                    [
                      'Avg. memory',
                      avg('mem') === null ? '—' : `${avg('mem')}%`,
                      'across reachable Nodes',
                    ],
                    [
                      'On newest agent',
                      newest ? `${onNewest} / ${versions.length}` : '—',
                      newest ? `on ${newest}` : 'no version reported',
                    ],
                  ] as const
                ).map(([label, value, note]) => (
                  <div key={label} className="min-w-0">
                    <dt className="truncate text-xs text-text-muted">{label}</dt>
                    <dd className="tabnum m-0 mt-0.5 text-[17px] font-semibold">{value}</dd>
                    <dd className="m-0 truncate text-xs text-text-muted">{note}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}
        </div>

        <div className="flex min-w-0 flex-col border-t border-line bg-canvas lg:border-l lg:border-t-0">
          <div className="flex items-center gap-2 px-5 pb-2 pt-5">
            <h2 className="m-0 text-sm font-semibold text-ink">Needs attention</h2>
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
              {loading && nodes.length === 0 ? 'Reading Nodes…' : 'No Node needs attention.'}
            </p>
          ) : (
            <ul className="m-0 max-h-[220px] list-none overflow-y-auto p-0 px-2 pb-3">
              {attention.map((n) => {
                const reasons = (n.degraded_reasons ?? []).map(degradedLabel);
                const advice =
                  n.status === 'offline'
                    ? 'Check power and network on the host'
                    : ADVICE[(n.degraded_reasons ?? [])[0] ?? ''];
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      onClick={() => setOpenId(n.id)}
                      className="group flex w-full items-start gap-3 rounded-control px-3 py-2.5 text-left transition-colors duration-150 ease-out hover:bg-raised"
                    >
                      <span className="mt-1.5 flex-none">
                        <StatusDot color={STATE_COLOR[TONE[n.status].tone]} size={8} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="mono block truncate text-[13px] font-medium text-ink">
                          {n.host}
                        </span>
                        <span className="block truncate text-xs leading-4 text-text-muted">
                          {reasons.length ? reasons.join(' · ') : seenText(n)}
                          {n.status === 'offline' && n.device_count > 0
                            ? ` · ${n.device_count} devices unreachable`
                            : ''}
                        </span>
                        {advice && (
                          <span className="mt-1 block text-xs leading-4 text-text-secondary">
                            {advice}
                          </span>
                        )}
                      </span>
                      <IconChevRight
                        size={16}
                        style={{ color: 'var(--text-faint)', marginTop: 2 }}
                      />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      <Panel noPad style={{ ...sectionStyle, minWidth: 0 }}>
        <div
          role="tablist"
          aria-label="Status"
          className="flex gap-1 overflow-x-auto border-b border-line px-3"
        >
          {(['all', ...STATUSES] as const).map((k) => {
            const on = tab === k;
            return (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setTab(k)}
                className={`relative h-11 flex-none inline-flex items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ease-out ${
                  on ? 'text-ink' : 'text-text-muted hover:text-ink'
                }`}
              >
                {k !== 'all' && <StatusDot color={STATE_COLOR[TONE[k].tone]} size={6} />}
                {k === 'all' ? 'All Nodes' : TONE[k].label}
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
            placeholder="Search host or version"
            icon={<IconSearch size={14} style={{ color: 'var(--text-muted)' }} />}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ flex: '1 1 200px', minWidth: 180, maxWidth: 320 }}
          />
          {platformOptions.length > 0 && (
            <div
              role="group"
              aria-label="Platform"
              className="inline-flex h-8 items-center rounded-control border border-line bg-inset p-0.5"
            >
              {([['all', 'All platforms'], ...platformOptions] as [string, string][]).map(
                ([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={platform === key}
                    onClick={() => setPlatform(key)}
                    className={`h-full whitespace-nowrap rounded px-2.5 text-xs font-medium transition-colors duration-150 ease-out ${
                      platform === key ? 'bg-raised text-ink' : 'text-text-secondary hover:text-ink'
                    }`}
                    style={
                      platform === key ? { boxShadow: '0 0 0 1px var(--line-control)' } : undefined
                    }
                  >
                    {label}
                  </button>
                ),
              )}
            </div>
          )}
        </div>

        {loading && nodes.length === 0 ? (
          <div aria-busy="true" aria-label="Loading nodes" className="flex flex-col gap-3 p-4">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        ) : nodes.length === 0 ? (
          <EmptyState
            icon={IconExternal}
            title="No Nodes enrolled"
            note={
              can('nodes:enroll')
                ? 'Press Enroll a Node, then run the installer on the machine the phones are plugged into.'
                : 'An administrator of this organisation enrolls a Node with a single-use enrollment token.'
            }
          />
        ) : rows.length === 0 ? (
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
                  setTab('all');
                  setPlatform('all');
                }}
              >
                Clear filters
              </Btn>
            }
          />
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Node</th>
                  <th scope="col">Status</th>
                  <th scope="col">Devices in use</th>
                  <th scope="col">CPU</th>
                  <th scope="col">Memory</th>
                  <th scope="col" className="num">
                    Disk free
                  </th>
                  <th scope="col">Agent</th>
                  <th scope="col">
                    <span className="sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((n) => {
                  const off = n.status === 'offline';
                  const reasons = (n.degraded_reasons ?? []).map(degradedLabel);
                  const diskLow = (n.degraded_reasons ?? []).includes('host_disk_low');
                  return (
                    <tr
                      key={n.id}
                      onClick={() => setOpenId(n.id)}
                      style={{
                        cursor: 'pointer',
                        background: openId === n.id ? 'var(--surface-inset)' : undefined,
                      }}
                    >
                      <td>
                        <div className="flex items-center gap-3">
                          <PlatformGlyph platform={n.platform} />
                          <div className="min-w-0">
                            <div className="mono truncate text-[13px] font-medium text-ink">
                              {n.host}
                            </div>
                            <div className="text-xs leading-4 text-text-muted">
                              {n.platform ? platformName(n.platform) : 'Unknown platform'}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <Status tone={TONE[n.status].tone} size="sm">
                          {TONE[n.status].label}
                        </Status>
                        {maintenanceLabel(n) && (
                          <div className="text-xs font-medium leading-4 text-text-secondary">
                            {maintenanceLabel(n)}
                          </div>
                        )}
                        <div
                          className="text-xs leading-4"
                          style={{
                            color: reasons.length ? 'var(--state-warn-text)' : 'var(--text-muted)',
                          }}
                        >
                          {reasons.length
                            ? reasons.join(' · ')
                            : off
                              ? seenText(n)
                              : `Heartbeat ${fmtAge(n.heartbeat_age)} ago`}
                        </div>
                      </td>
                      <td>
                        {off ? (
                          <span className="text-xs text-text-muted">
                            {n.device_count} unreachable
                          </span>
                        ) : (
                          <div className="flex items-center gap-2.5">
                            <span
                              className="flex gap-0.5"
                              role="img"
                              aria-label={`${n.devices_busy ?? 0} of ${n.device_count} devices in use`}
                            >
                              {Array.from({ length: Math.min(n.device_count, 12) }, (_, i) => (
                                <span
                                  key={i}
                                  className="h-3.5 w-2 rounded-[2px]"
                                  style={{
                                    background:
                                      i < (n.devices_busy ?? 0)
                                        ? 'var(--brand)'
                                        : 'var(--surface-inset)',
                                    boxShadow:
                                      i < (n.devices_busy ?? 0)
                                        ? undefined
                                        : 'inset 0 0 0 1px var(--line-control)',
                                  }}
                                />
                              ))}
                            </span>
                            <span className="tabnum text-xs text-text-muted">
                              <span className="font-medium text-ink">{n.devices_busy ?? '—'}</span>{' '}
                              / {n.device_count}
                            </span>
                          </div>
                        )}
                      </td>
                      <td>
                        <Meter pct={off ? null : n.cpu} hot={(n.cpu ?? 0) > 85} />
                      </td>
                      <td>
                        <Meter pct={off ? null : n.mem} hot={(n.mem ?? 0) > 90} />
                      </td>
                      <td
                        className="num tabnum"
                        style={
                          diskLow ? { color: 'var(--state-warn-text)', fontWeight: 500 } : undefined
                        }
                      >
                        {off || n.host_health?.disk_free_bytes == null ? (
                          <span className="text-text-muted">—</span>
                        ) : (
                          formatBytes(n.host_health.disk_free_bytes)
                        )}
                      </td>
                      <td>
                        <span className="mono text-xs">{n.version ?? '—'}</span>
                        {newest && n.version && newer(newest, n.version) && (
                          <div
                            className="text-xs leading-4 text-text-muted"
                            title={`Another Node here runs ${newest}`}
                          >
                            older than {newest}
                          </div>
                        )}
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
        {nodes.length > 0 && (
          <div className="border-t border-line px-4 py-2.5 text-xs leading-4 text-text-muted">
            Showing <span className="font-medium text-text-secondary">{rows.length}</span> of{' '}
            {nodes.length} Nodes
          </div>
        )}
      </Panel>

      <EnrollmentTokens nodes={nodes} createSignal={enrollSignal} />

      {open && (
        <NodeDrawer
          node={open}
          devices={devices.filter((d) => d.node_id === open.id)}
          onClose={() => setOpenId(null)}
          onChanged={can('nodes:enroll') ? refetch : null}
        />
      )}
    </Page>
  );
};

function Resource({ label, detail, pct }: { label: string; detail: string; pct: number | null }) {
  const hot = (pct ?? 0) > 90;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm text-text-secondary">{label}</span>
        <span className="text-xs text-text-muted">
          {detail}
          {pct !== null && (
            <>
              {' · '}
              <span
                className="tabnum font-medium"
                style={{ color: hot ? 'var(--state-warn-text)' : 'var(--text-primary)' }}
              >
                {pct}%
              </span>
            </>
          )}
        </span>
      </div>
      {pct !== null && (
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-inset">
          <div
            className="h-full rounded-full"
            style={{
              width: `${Math.min(100, pct)}%`,
              background: hot ? 'var(--state-warn)' : 'var(--line-strong)',
            }}
          />
        </div>
      )}
    </div>
  );
}

function NodeDrawer({
  node,
  devices,
  onClose,
  onChanged,
}: {
  node: DashboardNode;
  devices: DashboardDevice[];
  onClose: () => void;
  /** Null for a viewer who may not drain or revoke. */
  onChanged: (() => void) | null;
}) {
  useEscapeToClose(onClose);
  const h = node.host_health;
  const off = node.status === 'offline';
  const reasons = (node.degraded_reasons ?? []).map(degradedLabel);
  const memUsed =
    h?.memory_total_bytes != null && h.memory_available_bytes != null
      ? h.memory_total_bytes - h.memory_available_bytes
      : null;
  const dp = diskPct(node);
  return (
    <aside
      aria-label={`Node ${node.host}`}
      className="fixed bottom-0 right-0 top-14 z-30 flex w-full flex-col overflow-hidden border-l border-line bg-raised sm:w-[460px]"
      style={{ boxShadow: 'var(--shadow-menu)' }}
    >
      <header className="flex flex-none items-start gap-3 border-b border-line px-5 py-4">
        <PlatformGlyph platform={node.platform} />
        <div className="min-w-0 flex-1">
          <h2 className="mono m-0 truncate text-base font-semibold text-ink">{node.host}</h2>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
            <Status tone={TONE[node.status].tone} size="sm">
              {TONE[node.status].label}
            </Status>
            <span>{off ? seenText(node) : `Heartbeat ${fmtAge(node.heartbeat_age)} ago`}</span>
            {node.platform && <span>{platformName(node.platform)}</span>}
          </div>
        </div>
        <Btn variant="secondary" size="sm" onClick={onClose}>
          Close
        </Btn>
      </header>
      <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
        {reasons.length > 0 && (
          <div
            className="rounded-control border px-4 py-3"
            style={{
              borderColor: 'color-mix(in srgb, var(--state-warn) 35%, var(--line))',
              background: 'color-mix(in srgb, var(--state-warn) 7%, var(--surface-raised))',
            }}
          >
            <div className="font-semibold text-ink">{reasons.join(' · ')}</div>
            <div className="mt-0.5 text-sm text-text-secondary">
              Devices on it are still granted; this is information only.
            </div>
          </div>
        )}
        {off && (
          <div className="rounded-control border border-line bg-canvas px-4 py-3">
            <div className="font-semibold text-ink">Not reporting</div>
            <div className="mt-0.5 text-sm text-text-secondary">
              {seenText(node)}.{' '}
              {node.device_count > 0
                ? `Its ${node.device_count} devices are unavailable until it reconnects.`
                : ''}
            </div>
          </div>
        )}
        <section>
          <h3 className="m-0 text-sm font-semibold text-ink">Resources</h3>
          {off || !h ? (
            <p className="m-0 mt-2 text-sm text-text-muted">
              {off ? 'No data while the Node is offline.' : 'No sample from this Node yet.'}
            </p>
          ) : (
            <div className="mt-3 space-y-4">
              <Resource
                label="CPU"
                detail={
                  h.load_1m != null
                    ? `Load ${h.load_1m.toFixed(1)}${h.cpu_count ? ` on ${h.cpu_count} CPUs` : ''}`
                    : '—'
                }
                pct={node.cpu}
              />
              <Resource
                label="Memory"
                detail={
                  memUsed !== null && h.memory_total_bytes
                    ? `${formatBytes(memUsed)} of ${formatBytes(h.memory_total_bytes)}`
                    : '—'
                }
                pct={node.mem}
              />
              <Resource
                label="Disk"
                detail={
                  h.disk_free_bytes != null && h.disk_total_bytes
                    ? `${formatBytes(h.disk_free_bytes)} free of ${formatBytes(h.disk_total_bytes)}`
                    : '—'
                }
                pct={dp}
              />
            </div>
          )}
        </section>
        <section>
          <div className="flex items-baseline justify-between">
            <h3 className="m-0 text-sm font-semibold text-ink">Devices</h3>
            <span className="text-xs text-text-muted">{node.device_count} connected</span>
          </div>
          {devices.length === 0 ? (
            <p className="m-0 mt-2 text-sm text-text-muted">No device is attached to this Node.</p>
          ) : (
            <ul className="m-0 mt-2 list-none divide-y divide-line p-0">
              {devices.map((d) => {
                const st = primaryStatus(d);
                return (
                  <li key={d.id} className="flex items-center gap-3 py-2.5">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-ink">{d.name}</span>
                      <span className="block text-xs leading-4 text-text-muted">
                        {d.platform === 'ios' ? 'iOS' : 'Android'} {d.version}
                      </span>
                    </span>
                    <Status tone={st.tone} size="sm">
                      {st.label}
                    </Status>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        <section>
          <h3 className="m-0 text-sm font-semibold text-ink">Agent</h3>
          <dl className="m-0 mt-2">
            {(
              [
                ['Version', node.version ?? '—'],
                ['Protocol', node.protocol_version != null ? `v${node.protocol_version}` : '—'],
                [
                  'Enrolled',
                  node.enrolled_at ? new Date(node.enrolled_at).toLocaleDateString() : '—',
                ],
              ] as const
            ).map(([k, v]) => (
              <div
                key={k}
                className="flex items-center justify-between gap-3 border-b border-line py-2.5 last:border-b-0"
              >
                <dt className="text-sm text-text-muted">{k}</dt>
                <dd className="mono m-0 text-[13px] text-ink">{v}</dd>
              </div>
            ))}
          </dl>
        </section>
        {onChanged && <NodeMaintenance key={node.id} node={node} onChanged={onChanged} />}
      </div>
    </aside>
  );
}
