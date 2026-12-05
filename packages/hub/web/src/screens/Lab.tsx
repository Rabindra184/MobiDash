/**
 * The lab at a glance (docs/adr/0033): its verdict and key numbers, what needs action, open
 * alerts, how busy the devices were, and when alerts open. Reads only v1 routes, so every role
 * sees it. Laid out from the Control Room direction; every figure is one the Hub answers.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  Btn,
  CountChips,
  EmptyState,
  Field,
  FieldError,
  IconChevDown,
  IconRefresh,
  Panel,
  STATE_COLOR,
  Skeleton,
  Status,
  StatusDot,
} from '../primitives';
import type { StateTone } from '../primitives';
import { Page, errText, fieldStyle, fmtDate, sectionStyle } from './Account';
import { fetchAlertSettings, fetchLabHealth, fetchUtilisation, saveAlertSettings } from '../api';
import type { AlertSettings, LabHealth, LabStreams, UtilisationRow } from '../api';

const REFRESH_MS = 30_000;

/** What each attention item is, in words, with its tone: the word always beside the color. */
const ATTENTION: Record<string, [StateTone, string]> = {
  node_offline: ['error', 'Node offline'],
  node_degraded: ['warn', 'Node degraded'],
  device_quarantined: ['error', 'Quarantined'],
  device_offline: ['error', 'Disconnected'],
  cleanup_stuck: ['warn', 'Cleanup stuck'],
  device_health: ['warn', 'Health warning'],
  device_maintenance: ['off', 'Maintenance'],
};

const SEVERITY: Record<StateTone, { word: string; rank: number }> = {
  error: { word: 'Critical', rank: 0 },
  warn: { word: 'Warning', rank: 1 },
  off: { word: 'Info', rank: 2 },
  ok: { word: 'Info', rank: 3 },
  busy: { word: 'Info', rank: 3 },
  held: { word: 'Info', rank: 3 },
};

const ALERT_WORDS: Record<string, string> = {
  node_offline: 'Node offline',
  device_offline: 'Device offline',
  queue_stalled: 'Queue stalled',
};

/** The shares of a device's time, in the order they are drawn. Quarantine counts as maintenance. */
const SHARES = [
  { key: 'inUse', label: 'In use', tone: 'busy' },
  { key: 'available', label: 'Available', tone: 'ok' },
  { key: 'maintenance', label: 'Maintenance', tone: 'warn' },
  { key: 'offline', label: 'Offline', tone: 'off' },
] as const satisfies readonly { key: string; label: string; tone: StateTone }[];

const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
const pct1 = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(1)}%`);
const hours = (ms: number) =>
  ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;
const ago = (ms: number | null) =>
  ms === null
    ? '—'
    : ms < 60_000
      ? `${Math.round(ms / 1000)} s`
      : ms < 3_600_000
        ? `${Math.round(ms / 60_000)} min`
        : hours(ms);

/** How much of a row's known time went to one share, 0 to 1. */
const share = (r: UtilisationRow, key: (typeof SHARES)[number]['key']): number => {
  if (!r.knownMs) return 0;
  const ms =
    key === 'maintenance'
      ? (r.shares.maintenance ?? 0) + (r.shares.quarantined ?? 0)
      : (r.shares[key] ?? 0);
  return ms / r.knownMs;
};

/** When something began, in ms; an item with no start time sorts last of its severity. */
const sinceMs = (iso: string | null) => (iso ? Date.parse(iso) : Number.MAX_SAFE_INTEGER);

const caption = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' } as const;

/** One cell of the status strip: a label, a figure and a line under it. */
function Cell({
  label,
  value,
  unit,
  note,
  warn,
  children,
}: {
  label: string;
  value: React.ReactNode;
  unit?: string;
  note?: string;
  warn?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className="bg-raised p-4 flex flex-col gap-2 min-w-0">
      <div className="text-sm leading-5 font-medium text-text-secondary">{label}</div>
      <div className="text-[22px] leading-7 font-semibold tracking-[-0.6px] tabnum text-ink">
        {value}
        {unit && <span className="ml-1 text-[13px] font-normal text-text-muted">{unit}</span>}
      </div>
      {children}
      {note && (
        <div
          className="text-xs leading-4"
          style={{
            color: warn ? 'var(--state-warn-text)' : 'var(--text-muted)',
            fontWeight: warn ? 500 : 400,
          }}
        >
          {note}
        </div>
      )}
    </div>
  );
}

export const LabScreen = () => {
  const [health, setHealth] = useState<LabHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      setHealth(await fetchLabHealth());
      setError(null);
    } catch (err) {
      setError(errText(err));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const nodes = health?.nodes ?? [];
  const nodesUp = nodes.filter((n) => n.status !== 'offline').length;
  const degradedNodes = nodes.filter((n) => n.status === 'degraded').length;
  const by = health?.devices.byLifecycle ?? {};
  const free = by.AVAILABLE ?? 0;
  const inUse = (by.LEASED ?? 0) + (by.EXECUTING ?? 0);
  const total = health?.devices.total ?? 0;

  // Maintenance is information; everything else is something to do.
  const items = (health?.attention ?? [])
    .map((a) => ({ a, tone: (ATTENTION[a.kind] ?? ['warn', a.kind])[0] }))
    .sort(
      (x, y) =>
        SEVERITY[x.tone].rank - SEVERITY[y.tone].rank || sinceMs(x.a.since) - sinceMs(y.a.since),
    );
  const actionable = items.filter((i) => i.tone === 'error' || i.tone === 'warn').length;
  const critical = items.filter((i) => i.tone === 'error').length;
  const openAlerts = health?.alerts.length ?? 0;

  const verdict: { tone: StateTone; word: string } =
    nodes.length > 0 && nodesUp === 0
      ? { tone: 'error', word: 'Down' }
      : actionable > 0 || openAlerts > 0 || degradedNodes > 0
        ? { tone: 'warn', word: 'Degraded' }
        : { tone: 'ok', word: 'Operational' };

  return (
    <Page
      title="Lab"
      subtitle={
        <span className="inline-flex items-center gap-1.5">
          {health ? `Updated ${fmtDate(health.generatedAt)}` : 'Loading…'}
          <button
            type="button"
            aria-label="Refresh"
            disabled={refreshing}
            onClick={() => void load()}
            className="rounded p-0.5 text-text-muted hover:text-ink transition-colors duration-150 disabled:opacity-40"
          >
            <IconRefresh size={14} />
          </button>
        </span>
      }
    >
      {error && <FieldError>Failed to load: {error}</FieldError>}

      {/* Status: the verdict leads, the counts support it */}
      <section
        aria-label="Lab status"
        className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-[1.5fr_1fr_1fr_1fr_1fr] gap-px bg-line border border-line rounded-card overflow-hidden"
        style={sectionStyle}
      >
        {health ? (
          <>
            <div className="col-span-2 md:col-span-4 xl:col-span-1 bg-raised p-4 flex flex-col gap-2">
              <div className="text-sm leading-5 font-medium text-text-secondary">Lab status</div>
              <div className="flex items-center gap-2.5">
                <StatusDot color={STATE_COLOR[verdict.tone]} size={10} />
                <span className="text-[26px] leading-8 font-semibold tracking-[-0.8px] text-ink">
                  {verdict.word}
                </span>
              </div>
              <div className="text-xs leading-4 text-text-secondary">
                {verdict.tone === 'ok'
                  ? 'All nodes and devices are healthy'
                  : `${actionable} ${actionable === 1 ? 'item needs' : 'items need'} action · ${openAlerts} ${openAlerts === 1 ? 'alert' : 'alerts'} open`}
              </div>
            </div>
            <Cell
              label="Nodes up"
              value={nodesUp}
              unit={`/ ${nodes.length}`}
              note={
                nodes.length === 0
                  ? 'No Node connected'
                  : [
                      nodes.length - nodesUp > 0 ? `${nodes.length - nodesUp} offline` : '',
                      degradedNodes > 0 ? `${degradedNodes} degraded` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ') || 'All healthy'
              }
              warn={degradedNodes > 0 || (nodes.length > 0 && nodesUp < nodes.length)}
            />
            <Cell label="Devices free" value={free} unit={`/ ${total}`} note={`${inUse} in use`}>
              <div className="h-1 rounded-full bg-inset overflow-hidden" aria-hidden>
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${total ? (free / total) * 100 : 0}%`,
                    background: 'var(--state-ok)',
                  }}
                />
              </div>
            </Cell>
            <Cell
              label="Queue"
              value={health.queue.waiting}
              unit="waiting"
              note={health.queue.waiting ? `oldest ${ago(health.queue.oldestWaitMs)}` : 'No wait'}
              warn={health.queue.waiting > 0}
            />
            <Cell
              label="Sessions, 24 h"
              value={health.last24h.sessions.toLocaleString()}
              note={`${pct1(health.last24h.failureRate)} failed · ${health.last24h.quarantines} quarantined`}
            />
          </>
        ) : (
          <div className="col-span-full bg-raised p-4">
            <Skeleton height={64} />
          </div>
        )}
      </section>

      <div
        className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px] gap-4"
        style={sectionStyle}
      >
        {/* Needs action: the work queue for whoever is on call */}
        <Panel
          title={
            <span className="inline-flex items-center gap-2">
              Needs action
              {actionable > 0 && (
                <span
                  className="tabnum text-xs font-medium"
                  style={{ color: 'var(--state-error-text)' }}
                >
                  {actionable}
                </span>
              )}
              {critical > 0 && (
                <span className="text-xs font-normal text-text-muted">{critical} critical</span>
              )}
            </span>
          }
          noPad
          style={{ minWidth: 0 }}
        >
          {health && items.length === 0 && (
            <EmptyState
              title="Nothing needs action"
              note="Offline Nodes, quarantined or unplugged devices and stuck cleanups show here."
              inline
            />
          )}
          {health && items.length > 0 && (
            <div style={{ overflowX: 'auto' }}>
              <table className="ds-table">
                <thead>
                  <tr>
                    <th scope="col">Severity</th>
                    <th scope="col">Issue</th>
                    <th scope="col" className="num">
                      Open for
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map(({ a, tone }) => (
                    <tr key={`${a.kind}:${a.id}`} style={{ verticalAlign: 'top' }}>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className="inline-flex items-center gap-1.5">
                          <StatusDot color={STATE_COLOR[tone]} size={6} />
                          {SEVERITY[tone].word}
                        </span>
                      </td>
                      <td>
                        <div className="font-medium text-ink">
                          {a.name}{' '}
                          <span className="font-normal text-text-muted">
                            · {(ATTENTION[a.kind] ?? ['warn', a.kind])[1]}
                          </span>
                        </div>
                        {a.detail && <div style={caption}>{a.detail}</div>}
                      </td>
                      <td className="num" style={{ whiteSpace: 'nowrap' }}>
                        {a.since ? ago(Date.now() - Date.parse(a.since)) : '—'}
                        {a.since && (
                          <div style={{ ...caption, fontSize: 12 }}>since {fmtDate(a.since)}</div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {!health && !error && (
            <div style={{ padding: 16 }}>
              <Skeleton height={20} />
            </div>
          )}
        </Panel>

        {/* Alerts the lab has opened */}
        <Panel
          title="Open alerts"
          right={<span className="tabnum text-xs text-text-muted">{openAlerts}</span>}
          noPad
          style={{ minWidth: 0 }}
        >
          {health && openAlerts === 0 && (
            <EmptyState
              title="No open alerts"
              note="Alerts open by the rules below and are sent to your webhooks as lab_alert."
              inline
            />
          )}
          {health && openAlerts > 0 && (
            <ul>
              {health.alerts.map((a) => (
                <li key={a.id} className="px-4 py-3 border-b border-line last:border-0">
                  <div className="flex items-center gap-2">
                    <StatusDot color={STATE_COLOR.error} size={6} />
                    <span className="font-medium text-ink">{ALERT_WORDS[a.kind] ?? a.kind}</span>
                    <span className="ml-auto tabnum" style={caption}>
                      {ago(Date.now() - Date.parse(a.openedAt))}
                    </span>
                  </div>
                  {a.subjectName && (
                    <div className="mono text-xs text-text-secondary pl-3.5 mt-0.5">
                      {a.subjectName}
                    </div>
                  )}
                  {a.detail && (
                    <div className="pl-3.5" style={caption}>
                      {a.detail}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {health && openAlerts > 0 && (
            <div className="px-4 py-2 border-t border-line" style={caption}>
              Delivered to webhooks as <span className="mono text-xs">lab_alert</span>
            </div>
          )}
        </Panel>
      </div>

      {health && <ScreensPanel streams={health.streams} at={Date.parse(health.generatedAt)} />}

      <UtilisationPanel />
      <AlertRulesPanel />
    </Page>
  );
};

const secs = (ms: number | null) => (ms === null ? '—' : `${(ms / 1000).toFixed(1)} s`);
const rate = (kbps: number) => (kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mb/s` : `${kbps} kb/s`);
const CAUSE_WORDS: Record<string, string> = {
  node_refused: 'Node refused',
  open_timeout: 'No picture in time',
};

/**
 * Device screens (STR-012): starts, failures and drops in the last hour, and the screens open
 * now. From this Hub's memory, unlike the rest of the page, which reads the database.
 */
function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 120 }}>
      <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>{label}</span>
      <span className="tabnum" style={{ fontSize: 20, lineHeight: '28px', fontWeight: 600 }}>
        {value}
      </span>
      {note && (
        <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>{note}</span>
      )}
    </div>
  );
}

function ScreensPanel({ streams, at }: { streams: LabStreams; at: number }) {
  const h = streams.lastHour;
  return (
    <Panel
      title="Device screens"
      subtitle={
        streams.since
          ? `Counted by the Hub that answered, since ${fmtDate(streams.since)}, up to the last hour. With several Hubs, each counts its own.`
          : 'Live views of devices through this Hub'
      }
      style={sectionStyle}
      noPad
    >
      {!streams.available || !h ? (
        <EmptyState
          title="This Hub relays no device screens"
          note="Screens are relayed when Nodes connect over protocol v1 (XENON_NODE_TOKEN or the Node TLS listener)."
          compact
        />
      ) : (
        <>
          <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap', padding: 20 }}>
            <Figure
              label="Open now"
              value={`${streams.open.length} ${streams.open.length === 1 ? 'screen' : 'screens'}`}
              note={`${streams.open.reduce((n, o) => n + o.viewers, 0)} watching`}
            />
            <Figure
              label="Started, last hour"
              value={String(h.starts)}
              note={
                h.starts
                  ? `first picture in ${secs(h.startupMsMedian)}, 95% within ${secs(h.startupMsP95)}`
                  : undefined
              }
            />
            <Figure
              label="Failed to start"
              value={String(h.failedStarts)}
              note={
                h.failedStarts
                  ? `${h.failedByCause.node_refused} refused, ${h.failedByCause.open_timeout} timed out`
                  : undefined
              }
            />
            <Figure
              label="Dropped while watched"
              value={String(h.dropped)}
              note={h.slowViewers ? `${h.slowViewers} viewers cut off as too slow` : undefined}
            />
          </div>
          {h.failingDevices.length > 0 && (
            <div style={{ overflowX: 'auto', borderTop: '1px solid var(--line)' }}>
              <table className="ds-table">
                <thead>
                  <tr>
                    <th scope="col">Screen failed to start</th>
                    <th scope="col" className="num">
                      Times
                    </th>
                    <th scope="col">Last reason</th>
                    <th scope="col">Last</th>
                  </tr>
                </thead>
                <tbody>
                  {h.failingDevices.map((f) => (
                    <tr key={f.deviceId}>
                      <td className="primary">{f.name}</td>
                      <td className="num">{f.failures}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <Status tone="error" size="sm">
                          {CAUSE_WORDS[f.lastCause] ?? f.lastCause}
                        </Status>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(f.lastAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {streams.open.length > 0 && (
            <div style={{ overflowX: 'auto', borderTop: '1px solid var(--line)' }}>
              <table className="ds-table">
                <thead>
                  <tr>
                    <th scope="col">Open screen</th>
                    <th scope="col" className="num">
                      Watching
                    </th>
                    <th scope="col" className="num">
                      First picture
                    </th>
                    <th scope="col" className="num">
                      Frame rate
                    </th>
                    <th scope="col" className="num">
                      Bitrate
                    </th>
                    <th scope="col" className="num">
                      Last frame
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {streams.open.map((o) => (
                    <tr key={o.deviceId}>
                      <td className="primary">
                        {o.name}
                        {o.startupMs === null && (
                          <span style={{ color: 'var(--text-muted)' }}> starting</span>
                        )}
                      </td>
                      <td className="num">{o.viewers}</td>
                      <td className="num">{secs(o.startupMs)}</td>
                      <td className="num">{`${o.fps} fps`}</td>
                      <td className="num">{rate(o.kbps)}</td>
                      <td className="num">
                        {o.lastFrameAt ? `${ago(at - Date.parse(o.lastFrameAt))} ago` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p
                style={{ margin: 0, padding: '8px 12px', fontSize: 12, color: 'var(--text-muted)' }}
              >
                Rates are over the last 5 seconds. A screen that is not changing may send no frames,
                so a low rate alone is not a fault.
              </p>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

function UtilisationPanel() {
  const [days, setDays] = useState('7');
  const [by, setBy] = useState<'device' | 'node'>('device');
  const [rows, setRows] = useState<UtilisationRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRows(null);
    fetchUtilisation(Number(days), by)
      .then((r) => {
        setRows(r.items);
        setError(null);
      })
      .catch((err) => setError(errText(err)));
  }, [days, by]);

  // The fleet row: sessions add up; time shares weigh each row by the time it was known.
  const fleet = rows
    ? (() => {
        const known = rows.reduce((n, r) => n + r.knownMs, 0);
        const used = rows.reduce((n, r) => n + (r.shares.inUse ?? 0), 0);
        const sessions = rows.reduce((n, r) => n + r.sessions, 0);
        const failed = rows.reduce((n, r) => n + r.failed, 0);
        return {
          inUse: known ? used / known : null,
          sessions,
          failed,
          failureRate: sessions ? failed / sessions : null,
        };
      })()
    : null;

  return (
    <Panel
      title="Utilisation"
      subtitle={`Share of time each ${by === 'node' ? 'Node' : 'device'} spent in each state`}
      style={{ ...sectionStyle, minWidth: 0 }}
      noPad
      right={
        <div className="flex flex-wrap items-center gap-2">
          <CountChips
            label="Group by"
            value={by}
            onChange={(k) => setBy(k as 'device' | 'node')}
            options={[
              { key: 'device', label: 'Device' },
              { key: 'node', label: 'Node' },
            ]}
          />
          <CountChips
            label="Window"
            value={days}
            onChange={setDays}
            options={[
              { key: '1', label: '24 h' },
              { key: '7', label: '7 d' },
              { key: '30', label: '30 d' },
            ]}
          />
        </div>
      }
    >
      <div
        className="flex flex-wrap gap-x-4 gap-y-1 px-4 py-2 border-b border-line"
        style={caption}
      >
        {SHARES.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: 2,
                background: STATE_COLOR[s.tone],
                display: 'inline-block',
              }}
            />
            {s.label}
          </span>
        ))}
      </div>
      {error && (
        <div style={{ padding: '12px 20px' }}>
          <FieldError>Failed to load: {error}</FieldError>
        </div>
      )}
      {!rows && !error && (
        <div style={{ padding: 16 }}>
          <Skeleton height={20} />
        </div>
      )}
      {rows && rows.length === 0 && <EmptyState title="No devices yet" compact />}
      {rows && rows.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col">{by === 'node' ? 'Node' : 'Device'}</th>
                <th scope="col" style={{ width: '36%' }}>
                  Time split
                </th>
                <th scope="col" className="num">
                  In use
                </th>
                <th scope="col" className="num">
                  Sessions
                </th>
                <th scope="col" className="num">
                  Failure rate
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const high = r.failureRate !== null && r.failureRate > 0.08;
                return (
                  <tr key={r.id ?? 'none'}>
                    <td style={{ minWidth: 160 }} className="primary">
                      {r.name ?? (by === 'node' ? 'No Node' : r.udid)}
                      {by === 'node' && r.devices !== undefined && (
                        <span style={{ color: 'var(--text-muted)' }}> {r.devices} devices</span>
                      )}
                    </td>
                    <td>
                      {r.knownMs ? (
                        <div
                          role="img"
                          aria-label={SHARES.map((s) => `${s.label} ${pct(share(r, s.key))}`).join(
                            ', ',
                          )}
                          title={`In use ${hours(r.shares.inUse ?? 0)}, available ${hours(r.shares.available ?? 0)}`}
                          className="flex h-2 rounded-full overflow-hidden bg-inset"
                          style={{ gap: 1 }}
                        >
                          {SHARES.map((s) =>
                            share(r, s.key) > 0 ? (
                              <div
                                key={s.key}
                                style={{
                                  width: `${share(r, s.key) * 100}%`,
                                  background: STATE_COLOR[s.tone],
                                }}
                              />
                            ) : null,
                          )}
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>No time recorded</span>
                      )}
                    </td>
                    <td className="num font-medium">{pct(r.utilisation)}</td>
                    <td className="num">{r.sessions}</td>
                    <td
                      className="num"
                      style={
                        high ? { color: 'var(--state-error-text)', fontWeight: 500 } : undefined
                      }
                      title={r.failureRate === null ? undefined : `${r.failed} failed`}
                    >
                      {pct1(r.failureRate)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {fleet && (
              <tfoot>
                <tr style={{ background: 'var(--surface-canvas)', fontWeight: 500 }}>
                  <td>Fleet</td>
                  <td />
                  <td className="num">{pct(fleet.inUse)}</td>
                  <td className="num">{fleet.sessions.toLocaleString()}</td>
                  <td className="num">{pct1(fleet.failureRate)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </Panel>
  );
}

/** When alerts open: a setting, so it stays folded, with its values in one line, until asked for. */
function AlertRulesPanel() {
  const [settings, setSettings] = useState<AlertSettings | null>(null);
  const [draft, setDraft] = useState<AlertSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    fetchAlertSettings()
      .then((s) => {
        setSettings(s);
        setDraft(s);
      })
      .catch((err) => setError(errText(err)));
  }, []);

  const fields: [keyof AlertSettings, string, string, string][] = [
    ['nodeOfflineMinutes', 'Node offline for', 'A Node without a heartbeat', 'Node offline'],
    [
      'deviceOfflineMinutes',
      'Device unplugged for',
      'On a Node that is up; never in maintenance',
      'Device unplugged',
    ],
    ['queueWaitMinutes', 'Queue waiting for', 'The oldest request for a device', 'Queue wait'],
  ];

  const dirty =
    !!settings &&
    !!draft &&
    fields.some(([key]) => (draft[key] as number) !== (settings[key] as number));

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const { nodeOfflineMinutes, deviceOfflineMinutes, queueWaitMinutes } = draft;
      const next = await saveAlertSettings({
        nodeOfflineMinutes,
        deviceOfflineMinutes,
        queueWaitMinutes,
      });
      setSettings({ ...next, canChange: settings?.canChange });
      setDraft({ ...next, canChange: settings?.canChange });
      setSaved(true);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const summary = settings
    ? fields
        .map(([key, , , short]) => {
          const m = settings[key] as number;
          return `${short} ${m === 0 ? 'off' : `${m} min`}`;
        })
        .join(' · ')
    : '';

  return (
    <Panel noPad style={sectionStyle}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-canvas transition-colors duration-150 rounded-card"
      >
        <h2 className="m-0 text-[14px] leading-5 font-semibold text-ink">Alert rules</h2>
        <span className="min-w-0 flex-1 truncate" style={caption}>
          {summary || (error ? '' : 'Loading…')}
        </span>
        <span className="inline-flex items-center gap-1 text-xs font-medium text-brand">
          {open ? 'Close' : settings?.canChange ? 'Edit' : 'View'}
          <span
            style={{
              display: 'inline-flex',
              transform: open ? 'rotate(180deg)' : undefined,
              transition: 'transform 150ms ease-out',
            }}
          >
            <IconChevDown size={14} />
          </span>
        </span>
      </button>
      {open && draft && (
        <>
          <div className="border-t border-line p-4 grid grid-cols-1 md:grid-cols-3 gap-5">
            {fields.map(([key, label, help]) => (
              <Field key={key} label={label} help={`${help}. 0 turns it off.`}>
                <span className="flex items-center gap-2">
                  <input
                    type="number"
                    min={0}
                    max={10080}
                    value={draft[key] as number}
                    disabled={!settings?.canChange}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        [key]: Math.max(0, Math.trunc(Number(e.target.value) || 0)),
                      })
                    }
                    className="tabnum"
                    style={{ ...fieldStyle, width: 120 }}
                  />
                  <span style={{ color: 'var(--text-muted)' }}>minutes</span>
                </span>
              </Field>
            ))}
          </div>
          <div className="border-t border-line px-4 py-2.5 flex flex-wrap items-center gap-2">
            {settings?.canChange ? (
              <>
                <Btn variant="primary" disabled={busy || !dirty} onClick={() => void save()}>
                  {busy ? 'Saving…' : 'Save rules'}
                </Btn>
                <Btn
                  variant="secondary"
                  disabled={busy || !dirty}
                  onClick={() => settings && setDraft(settings)}
                >
                  Discard
                </Btn>
                <span style={caption} aria-live="polite">
                  {dirty
                    ? 'Unsaved changes'
                    : saved
                      ? 'Saved. Applies to the next check, within 30 seconds.'
                      : 'Applies to the next check, within 30 seconds.'}
                </span>
              </>
            ) : (
              <span style={caption}>An organisation admin can change these.</span>
            )}
          </div>
        </>
      )}
      {error && (
        <div className="px-4 pb-3">
          <FieldError>{error}</FieldError>
        </div>
      )}
    </Panel>
  );
}
