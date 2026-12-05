// A device's state history (DEV-010): every change of its lifecycle and connection state.
import { useCallback, useEffect, useState } from 'react';
import { Btn, Dialog, ErrorBanner, Skeleton, Status } from '../primitives';
import { fetchDeviceHistory } from '../api';
import type { DeviceHistoryEvent } from '../api';
import { connectionState, deviceState } from './RemoteControl';

type Kind = 'all' | 'lifecycle' | 'connection';

const PAGE = 50;

/** What caused a change, in words. Unknown causes are shown as they are stored. */
const CAUSE_LABEL: Record<string, string> = {
  inventory: 'Node report',
  'inventory.missing': 'Missing from Node report',
  'node.disconnected': 'Node disconnected',
  'lease.acquired': 'Lease granted',
  'lease.released': 'Lease released',
  'lease.expired': 'Lease expired',
  'lease.ended': 'Lease ended',
  'reservation.created': 'Reserved',
  'reservation.released': 'Reservation released',
  'reservation.expired': 'Reservation expired',
  'reservation.ended': 'Reservation ended',
  'cleanup.succeeded': 'Cleanup finished',
  'cleanup.failed': 'Cleanup failed',
  'cleanup.owed': 'Cleanup owed',
  'grant.failures': 'Repeated grant failures',
  'device.maintenance_enter': 'Maintenance started',
  'device.maintenance_exit': 'Maintenance ended',
  'device.quarantine': 'Quarantined',
  'device.unquarantine': 'Quarantine cleared',
};

const stateOf = (e: Pick<DeviceHistoryEvent, 'kind'>, state: string) =>
  e.kind === 'connection' ? connectionState(state) : deviceState(state);

const when = (iso: string) =>
  new Date(iso).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

/** Who, without identifiers that mean nothing at a glance: the Hub, a Node, or a person or key. */
const Actor = ({ actor }: { actor: DeviceHistoryEvent['actor'] }) => {
  if (!actor) return <span>unknown</span>;
  if (actor.type === 'system') return <span>Hub</span>;
  if (actor.type === 'bootstrap') return <span>Bootstrap key</span>;
  return (
    <span>
      {actor.type === 'node' ? 'Node' : actor.type.replace('_', ' ')}{' '}
      <span className="mono" title={actor.id}>
        {actor.type === 'node' ? actor.id.slice(0, 8) : actor.id}
      </span>
    </span>
  );
};

const Row = ({ e }: { e: DeviceHistoryEvent }) => {
  const to = stateOf(e, e.to);
  const caption = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' } as const;
  return (
    <li
      style={{
        padding: '10px 0',
        borderTop: '1px solid var(--line)',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
        <Status tone={to.tone} size="sm">
          {to.label}
        </Status>
        <span style={caption}>
          {e.kind === 'connection' ? 'connection' : 'state'}
          {e.from ? ` · was ${stateOf(e, e.from).label.toLowerCase()}` : ' · first seen'}
        </span>
        <span className="tabnum" style={{ ...caption, marginLeft: 'auto', whiteSpace: 'nowrap' }}>
          <time dateTime={e.at}>{when(e.at)}</time>
        </span>
      </div>
      <div style={{ ...caption, color: 'var(--text-secondary)' }}>
        {e.cause ? (CAUSE_LABEL[e.cause] ?? e.cause) : 'No cause recorded'} ·{' '}
        <Actor actor={e.actor} />
      </div>
      {e.reason && (
        <div style={{ ...caption, overflowWrap: 'anywhere' }} title={e.reason}>
          {e.reason}
        </div>
      )}
    </li>
  );
};

export interface DeviceHistoryDialogProps {
  device: { id: string; name: string; udid: string };
  onClose: () => void;
}

export const DeviceHistoryBody = ({
  device,
}: {
  device: { id: string; name: string; udid: string };
}) => {
  const [kind, setKind] = useState<Kind>('all');
  const [events, setEvents] = useState<DeviceHistoryEvent[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(
    async (cursor?: string) => {
      setLoading(true);
      setError(null);
      try {
        const page = await fetchDeviceHistory(device.id, {
          kind: kind === 'all' ? undefined : kind,
          cursor,
          limit: PAGE,
        });
        setEvents((prev) => (cursor ? [...prev, ...page.events] : page.events));
        setNext(page.next);
      } catch (err) {
        setError(err as Error);
      } finally {
        setLoading(false);
      }
    },
    [device.id, kind],
  );

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span
          className="mono"
          style={{
            fontSize: 12,
            color: 'var(--text-muted)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
          title={device.udid}
        >
          {device.udid}
        </span>
        <div
          role="group"
          aria-label="Show"
          style={{
            marginLeft: 'auto',
            display: 'inline-flex',
            background: 'var(--surface-inset)',
            border: '1px solid var(--line)',
            borderRadius: 6,
            padding: 2,
            flex: 'none',
          }}
        >
          {(
            [
              ['all', 'All'],
              ['lifecycle', 'State'],
              ['connection', 'Connection'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={kind === key}
              onClick={() => setKind(key)}
              style={{
                padding: '2px 8px',
                fontSize: 12,
                lineHeight: '20px',
                borderRadius: 4,
                color: kind === key ? 'var(--text-primary)' : 'var(--text-muted)',
                background: kind === key ? 'var(--surface-raised)' : 'transparent',
                boxShadow: kind === key ? '0 0 0 1px var(--line-control)' : 'none',
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {error && <ErrorBanner error={error} onRetry={() => void load()} />}

      <div style={{ maxHeight: '55vh', overflowY: 'auto', marginTop: -8 }}>
        {loading && events.length === 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 12 }}>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={36} />
            ))}
          </div>
        ) : events.length === 0 && !error ? (
          <p style={{ margin: '12px 0 0', fontSize: 14, color: 'var(--text-muted)' }}>
            No changes recorded yet.
          </p>
        ) : (
          <ul aria-label="State changes" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {events.map((e) => (
              <Row key={e.id} e={e} />
            ))}
          </ul>
        )}
        {next && (
          <div style={{ paddingTop: 12, borderTop: '1px solid var(--line)' }}>
            <Btn variant="outline" size="sm" disabled={loading} onClick={() => void load(next)}>
              {loading ? 'Loading…' : 'Load older'}
            </Btn>
          </div>
        )}
      </div>
    </>
  );
};

export const DeviceHistoryDialog = ({ device, onClose }: DeviceHistoryDialogProps) => (
  <Dialog
    title={`History · ${device.name}`}
    onClose={onClose}
    width={560}
    actions={
      <Btn variant="outline" size="sm" onClick={onClose}>
        Close
      </Btn>
    }
  >
    <DeviceHistoryBody device={device} />
  </Dialog>
);
