// One device's detail: what it is, where it is, and its newest health sample (DEV-006,
// docs/adr/0023). Values come from GET /v1/devices, which the Devices screen already polls.
import type { ReactNode } from 'react';
import { Btn, Dialog, Status } from '../primitives';
import type { DashboardDevice } from '../types';
import { formatBytes, relTime } from '../format';
import { THERMAL, warningLabel } from '../health';
import { notReadyMessage } from '../notReady';
import { connectionState, deviceState } from './RemoteControl';

const caption = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' } as const;
const faint = { color: 'var(--text-muted)' } as const;

const Row = ({
  label,
  children,
  note,
}: {
  label: string;
  children: ReactNode;
  note?: ReactNode;
}) => (
  <>
    <dt style={{ ...caption, paddingTop: 2 }}>{label}</dt>
    <dd style={{ margin: 0, fontSize: 14, lineHeight: '20px', color: 'var(--text-primary)' }}>
      {children}
      {note && <div style={caption}>{note}</div>}
    </dd>
  </>
);

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section aria-label={title} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
    <h3 style={{ margin: 0, fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>
      {title}
    </h3>
    <dl
      style={{
        margin: 0,
        display: 'grid',
        gridTemplateColumns: '140px 1fr',
        rowGap: 8,
        columnGap: 12,
      }}
    >
      {children}
    </dl>
  </section>
);

const percent = (part: number, whole: number) =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : '';

export interface DeviceDetailDialogProps {
  device: DashboardDevice;
  onClose: () => void;
}

export const DeviceDetailBody = ({ device: d }: { device: DashboardDevice }) => {
  const h = d.health ?? null;
  const warnings = d.health_warnings ?? [];
  const unsupported = new Set(h?.unsupported ?? []);
  const os = d.platform === 'ios' ? 'iOS' : 'Android';
  // Absent from a sample: either the platform cannot report it, or this read missed it.
  const missing = (metric: string) =>
    unsupported.has(metric) ? (
      <span style={faint}>Not readable on {os}</span>
    ) : (
      <span style={faint}>Not reported</span>
    );
  const b = h?.battery;
  const power =
    b?.charging === true
      ? 'Charging'
      : b?.powered === true
        ? 'On external power, not charging'
        : b?.powered === false
          ? 'On battery'
          : undefined;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <Section title="Health">
        {!h ? (
          <Row label="Status">
            <span style={faint}>No health report yet</span>
          </Row>
        ) : (
          <>
            <Row
              label="Reported"
              note={h.error ? `The Node could not read the device: ${h.error}` : undefined}
            >
              <time dateTime={h.sampledAt} className="tabnum">
                {relTime(new Date(d.health_reported_at ?? h.sampledAt).getTime())}
              </time>
              {d.node_host && <span style={caption}> · by {d.node_host}</span>}
            </Row>
            {warnings.length > 0 && (
              <Row label="Needs a look">
                <span style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
                  {warnings.map((w) => (
                    <Status key={w} tone="warn" size="sm">
                      {warningLabel(w)}
                    </Status>
                  ))}
                </span>
              </Row>
            )}
            <Row label="Battery" note={power}>
              {b ? <span className="tabnum">{b.level_percent}%</span> : missing('battery')}
              {b?.condition && b.condition !== 'good' && (
                <span style={caption}> · condition {b.condition.replace('_', ' ')}</span>
              )}
            </Row>
            <Row label="Battery temperature">
              {b?.temperature_c != null ? (
                <span className="tabnum">{b.temperature_c.toFixed(1)} °C</span>
              ) : (
                missing('temperature')
              )}
            </Row>
            <Row label="Thermal status">
              {h.thermal ? (
                <Status tone={THERMAL[h.thermal]?.tone ?? 'off'} size="sm">
                  {THERMAL[h.thermal]?.label ?? h.thermal}
                </Status>
              ) : (
                missing('thermal')
              )}
            </Row>
            <Row
              label="Storage"
              note={
                h.storage
                  ? `${percent(h.storage.free_bytes, h.storage.total_bytes)} free on the data partition`
                  : undefined
              }
            >
              {h.storage ? (
                <span className="tabnum">
                  {formatBytes(h.storage.free_bytes)} free of {formatBytes(h.storage.total_bytes)}
                </span>
              ) : (
                missing('storage')
              )}
            </Row>
            <Row
              label="Memory"
              note={
                h.memory
                  ? `${percent(h.memory.available_bytes, h.memory.total_bytes)} available`
                  : undefined
              }
            >
              {h.memory ? (
                <span className="tabnum">
                  {formatBytes(h.memory.available_bytes)} available of{' '}
                  {formatBytes(h.memory.total_bytes)}
                </span>
              ) : (
                missing('memory')
              )}
            </Row>
          </>
        )}
      </Section>

      <Section title="Device">
        {d.state && (
          <Row label="State">
            <Status tone={deviceState(d.state).tone} size="sm">
              {deviceState(d.state).label}
            </Status>
          </Row>
        )}
        {d.connection && (
          <Row label="Connection">
            <Status tone={connectionState(d.connection).tone} size="sm">
              {connectionState(d.connection).label}
            </Status>
            {notReadyMessage(d.connection, d.not_ready_reason) && (
              <div style={caption}>{notReadyMessage(d.connection, d.not_ready_reason)}</div>
            )}
          </Row>
        )}
        <Row label="Model">
          {d.model ?? <span style={faint}>Unknown</span>}
          {d.manufacturer && <span style={caption}> · {d.manufacturer}</span>}
        </Row>
        <Row label="System">
          {os} {d.version}
          {d.device_type && d.device_type !== 'real' && (
            <span style={caption}>
              {' · '}
              {d.device_type === 'simulator' ? 'Simulator' : 'Emulator'}
            </span>
          )}
        </Row>
        <Row label="Node">{d.node_host ?? <span style={faint}>None</span>}</Row>
        <Row label="UDID">
          <span className="mono" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>
            {d.udid}
          </span>
        </Row>
      </Section>
    </div>
  );
};

export const DeviceDetailDialog = ({ device, onClose }: DeviceDetailDialogProps) => (
  <Dialog
    title={device.name}
    onClose={onClose}
    width={560}
    actions={
      <Btn variant="outline" size="sm" onClick={onClose}>
        Close
      </Btn>
    }
  >
    <DeviceDetailBody device={device} />
  </Dialog>
);
