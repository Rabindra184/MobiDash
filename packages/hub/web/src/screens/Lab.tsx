/**
 * The lab at a glance (docs/adr/0033): what needs attention, open alerts, how busy the devices
 * were, and when alerts open. Reads only v1 routes, so every role sees it.
 */
import { useCallback, useEffect, useState } from 'react';
import { Btn, EmptyState, Field, FieldError, Panel, Skeleton, Status } from '../primitives';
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

const ALERT_WORDS: Record<string, string> = {
  node_offline: 'Node offline',
  device_offline: 'Device offline',
  queue_stalled: 'Queue stalled',
};

const pct = (x: number | null) => (x === null ? '—' : `${Math.round(x * 100)}%`);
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

export const LabScreen = () => {
  const [health, setHealth] = useState<LabHealth | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setHealth(await fetchLabHealth());
      setError(null);
    } catch (err) {
      setError(errText(err));
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const nodes = health?.nodes ?? [];
  const count = (s: string) => nodes.filter((n) => n.status === s).length;
  const by = health?.devices.byLifecycle ?? {};

  return (
    <Page
      title="Lab"
      subtitle="What needs attention, how busy the devices were, and when you are alerted."
    >
      {error && <FieldError>Failed to load: {error}</FieldError>}
      <Panel
        title="Now"
        subtitle={health ? `Updated ${fmtDate(health.generatedAt)}` : 'Loading…'}
        style={sectionStyle}
      >
        {health ? (
          <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
            <Figure
              label="Nodes"
              value={`${count('online') + count('degraded')} of ${nodes.length} up`}
              note={count('degraded') ? `${count('degraded')} degraded` : undefined}
            />
            <Figure
              label="Devices"
              value={`${by.AVAILABLE ?? 0} free`}
              note={`${(by.LEASED ?? 0) + (by.EXECUTING ?? 0)} in use, ${health.devices.total} in all`}
            />
            <Figure
              label="Queue"
              value={`${health.queue.waiting} waiting`}
              note={health.queue.waiting ? `oldest ${ago(health.queue.oldestWaitMs)}` : undefined}
            />
            <Figure
              label="Last 24 hours"
              value={`${health.last24h.sessions} sessions`}
              note={`${pct(health.last24h.failureRate)} failed`}
            />
            <Figure
              label="Quarantines, 24 h"
              value={String(health.last24h.quarantines)}
              note={`${health.last24h.cleanupFailures} cleanup failures`}
            />
          </div>
        ) : (
          <Skeleton height={48} />
        )}
      </Panel>

      <Panel title="Needs attention" style={sectionStyle} noPad>
        {health && health.attention.length === 0 && (
          <EmptyState
            title="Nothing needs attention"
            note="Offline Nodes, quarantined or unplugged devices and stuck cleanups show here."
            compact
          />
        )}
        {health && health.attention.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">What</th>
                  <th scope="col">Which</th>
                  <th scope="col">Since</th>
                  <th scope="col">Detail</th>
                </tr>
              </thead>
              <tbody>
                {health.attention.map((a) => {
                  const [tone, word] = ATTENTION[a.kind] ?? ['warn', a.kind];
                  return (
                    <tr key={`${a.kind}:${a.id}`}>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <Status tone={tone} size="sm">
                          {word}
                        </Status>
                      </td>
                      <td>
                        {a.name}
                        <span style={{ color: 'var(--text-muted)' }}> {a.subjectType}</span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(a.since)}</td>
                      <td style={{ color: 'var(--text-secondary)' }}>{a.detail ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {!health && !error && (
          <div style={{ padding: 20 }}>
            <Skeleton height={20} />
          </div>
        )}
      </Panel>

      {health && <ScreensPanel streams={health.streams} at={Date.parse(health.generatedAt)} />}

      <Panel title="Alerts" subtitle="Open now" style={sectionStyle} noPad>
        {health && health.alerts.length === 0 && (
          <EmptyState
            title="No open alerts"
            note="Alerts open by the thresholds below and are sent to your webhooks as lab_alert."
            compact
          />
        )}
        {health && health.alerts.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="ds-table">
              <thead>
                <tr>
                  <th scope="col">Alert</th>
                  <th scope="col">Which</th>
                  <th scope="col">Opened</th>
                  <th scope="col">Detail</th>
                </tr>
              </thead>
              <tbody>
                {health.alerts.map((a) => (
                  <tr key={a.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <Status tone="error" size="sm">
                        {ALERT_WORDS[a.kind] ?? a.kind}
                      </Status>
                    </td>
                    <td>{a.subjectName ?? '—'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(a.openedAt)}</td>
                    <td style={{ color: 'var(--text-secondary)' }}>{a.detail ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <UtilisationPanel />
      <AlertSettingsPanel />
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
  const [days, setDays] = useState(7);
  const [by, setBy] = useState<'device' | 'node'>('device');
  const [rows, setRows] = useState<UtilisationRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRows(null);
    fetchUtilisation(days, by)
      .then((r) => {
        setRows(r.items);
        setError(null);
      })
      .catch((err) => setError(errText(err)));
  }, [days, by]);

  return (
    <Panel
      title="Utilisation"
      subtitle="In use is the time leased to a session; available is free and connected"
      style={{ ...sectionStyle, minWidth: 0 }}
      noPad
      right={
        <div style={{ display: 'flex', gap: 8 }}>
          <select
            aria-label="Group by"
            value={by}
            onChange={(e) => setBy(e.target.value as 'device' | 'node')}
            style={fieldStyle}
          >
            <option value="device">By device</option>
            <option value="node">By Node</option>
          </select>
          <select
            aria-label="Window"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            style={fieldStyle}
          >
            {[1, 7, 30].map((d) => (
              <option key={d} value={d}>
                Last {d === 1 ? 'day' : `${d} days`}
              </option>
            ))}
          </select>
        </div>
      }
    >
      {error && (
        <div style={{ padding: '12px 20px' }}>
          <FieldError>Failed to load: {error}</FieldError>
        </div>
      )}
      {!rows && !error && (
        <div style={{ padding: 20 }}>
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
                <th scope="col" style={{ textAlign: 'right' }}>
                  In use
                </th>
                <th scope="col" style={{ textAlign: 'right' }}>
                  Available
                </th>
                <th scope="col" style={{ textAlign: 'right' }}>
                  Offline
                </th>
                <th scope="col" style={{ textAlign: 'right' }}>
                  Maintenance
                </th>
                <th scope="col" style={{ textAlign: 'right' }}>
                  Sessions
                </th>
                <th scope="col" style={{ textAlign: 'right' }}>
                  Failed
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id ?? 'none'}>
                  <td style={{ minWidth: 160 }}>
                    {r.name ?? (by === 'node' ? 'No Node' : r.udid)}
                    {by === 'node' && r.devices !== undefined && (
                      <span style={{ color: 'var(--text-muted)' }}> {r.devices} devices</span>
                    )}
                  </td>
                  <td
                    className="tabnum"
                    style={{ textAlign: 'right' }}
                    title={hours(r.shares.inUse)}
                  >
                    {pct(r.utilisation)}
                  </td>
                  <td
                    className="tabnum"
                    style={{ textAlign: 'right' }}
                    title={hours(r.shares.available)}
                  >
                    {r.knownMs ? pct(r.shares.available / r.knownMs) : '—'}
                  </td>
                  <td className="tabnum" style={{ textAlign: 'right' }}>
                    {r.knownMs ? hours(r.shares.offline) : '—'}
                  </td>
                  <td className="tabnum" style={{ textAlign: 'right' }}>
                    {r.knownMs ? hours(r.shares.maintenance + r.shares.quarantined) : '—'}
                  </td>
                  <td className="tabnum" style={{ textAlign: 'right' }}>
                    {r.sessions}
                  </td>
                  <td className="tabnum" style={{ textAlign: 'right' }}>
                    {r.failureRate === null ? '—' : `${r.failed} (${pct(r.failureRate)})`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function AlertSettingsPanel() {
  const [settings, setSettings] = useState<AlertSettings | null>(null);
  const [draft, setDraft] = useState<AlertSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetchAlertSettings()
      .then((s) => {
        setSettings(s);
        setDraft(s);
      })
      .catch((err) => setError(errText(err)));
  }, []);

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

  const fields: [keyof AlertSettings, string, string][] = [
    ['nodeOfflineMinutes', 'Node offline for', 'A Node without a heartbeat'],
    ['deviceOfflineMinutes', 'Device unplugged for', 'On a Node that is up; never in maintenance'],
    ['queueWaitMinutes', 'Queue waiting for', 'The oldest request for a device'],
  ];

  return (
    <Panel title="Alert thresholds" subtitle="Minutes; 0 turns an alert off" style={sectionStyle}>
      {!draft && !error && <Skeleton height={40} />}
      {draft && (
        <div style={{ display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          {fields.map(([key, label, help]) => (
            <Field key={key} label={label} help={help}>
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
            </Field>
          ))}
          {settings?.canChange ? (
            <Btn variant="primary" size="lg" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save'}
            </Btn>
          ) : (
            <span style={{ color: 'var(--text-muted)', fontSize: 14 }}>
              An organisation admin can change these.
            </span>
          )}
        </div>
      )}
      {saved && (
        <div style={{ marginTop: 12, color: 'var(--text-secondary)', fontSize: 14 }}>Saved.</div>
      )}
      {error && (
        <div style={{ marginTop: 12 }}>
          <FieldError>{error}</FieldError>
        </div>
      )}
    </Panel>
  );
}
