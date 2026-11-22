import { useEffect, useState } from 'react';
import {
  Btn,
  Panel,
  Tag,
  Platform as PlatformBadge,
  IconReserve,
  IconPlus,
  LoadError,
  EmptyState,
  Field,
  FieldError,
  Skeleton,
  Status,
  controlStyle,
} from '../primitives';
import { Page, sectionStyle } from './Account';
import { useMe } from '../LoginGate';
import { fetchReservations, reserveDevice, releaseReservation, useResource } from '../api';
import type { Reservation } from '../types';

function formatRemaining(ms: number): string {
  if (ms <= 0) return 'expired';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

export const ReservationsScreen = () => {
  const { data: reservations, refetch, loading, error } = useResource(fetchReservations);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  // Hidden without the permission; the Hub refuses it anyway.
  const canReserve = useMe().can('reservations:own');

  const release = async (udid: string) => {
    setBusy(udid);
    setActionErr(null);
    try {
      await releaseReservation(udid);
      refetch();
    } catch (err: any) {
      setActionErr(err?.message ?? 'Release failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Page title="Reservations">
      <Panel
        title="Active reservations"
        subtitle={loading ? 'Loading…' : `${reservations.length} active`}
        style={sectionStyle}
        noPad
        right={
          canReserve ? (
            <Btn
              variant="primary"
              size="sm"
              icon={<IconPlus size={16} />}
              onClick={() => setDialogOpen(true)}
            >
              Reserve device
            </Btn>
          ) : undefined
        }
      >
        {error && <LoadError error={error} />}
        {actionErr && (
          <div style={{ padding: '12px 20px', borderBottom: '1px solid var(--line)' }}>
            <FieldError>{actionErr}</FieldError>
          </div>
        )}
        {loading && reservations.length === 0 && (
          <div
            aria-busy="true"
            aria-label="Loading reservations"
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 20 }}
          >
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} height={20} />
            ))}
          </div>
        )}
        {!loading && reservations.length === 0 && (
          <EmptyState
            icon={IconReserve}
            title="No active reservations"
            note={
              canReserve
                ? 'Reserve a device to keep it for your own sessions.'
                : 'Reserved devices appear here.'
            }
          />
        )}
        {reservations.length > 0 && (
          <ReservationTable
            rows={reservations}
            onRelease={canReserve ? release : null}
            busyUdid={busy}
          />
        )}
      </Panel>
      {dialogOpen && (
        <ReserveDialog
          onClose={() => setDialogOpen(false)}
          onReserved={() => {
            setDialogOpen(false);
            refetch();
          }}
        />
      )}
    </Page>
  );
};

function ReservationTable({
  rows,
  onRelease,
  busyUdid,
}: {
  rows: Reservation[];
  onRelease: ((udid: string) => void) | null;
  busyUdid: string | null;
}) {
  return (
    <table className="ds-table">
      <thead>
        <tr>
          <th scope="col">Device</th>
          <th scope="col">Reserved by</th>
          <th scope="col">Remaining</th>
          <th scope="col">Reason</th>
          <th scope="col" style={{ width: 120 }}>
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.udid}>
            <td>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {r.platform && <PlatformBadge os={r.platform} size={14} />}
                <span className="primary" style={{ color: 'var(--text-primary)' }}>
                  {r.name}
                </span>
                {r.version && <Tag>{r.version}</Tag>}
              </div>
            </td>
            <td>{r.reservedBy}</td>
            <td className="tabnum" style={{ whiteSpace: 'nowrap' }}>
              {r.remainingMs < 300000 ? (
                <Status tone="warn" size="sm">
                  {formatRemaining(r.remainingMs)}
                </Status>
              ) : (
                formatRemaining(r.remainingMs)
              )}
            </td>
            <td>{r.reservationReason ?? '—'}</td>
            <td className="actions">
              {onRelease && (
                <Btn
                  variant="outline"
                  size="sm"
                  disabled={busyUdid === r.udid}
                  onClick={() => onRelease(r.udid)}
                >
                  {busyUdid === r.udid ? '…' : 'Release'}
                </Btn>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ReserveDialog({ onClose, onReserved }: { onClose: () => void; onReserved: () => void }) {
  const [udid, setUdid] = useState('');
  const [who, setWho] = useState('');
  const [hours, setHours] = useState<number>(1);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Esc to close; avoid closing while a submit is in-flight.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!udid.trim() || !who.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await reserveDevice(udid.trim(), {
        reservedBy: who.trim(),
        duration: Math.max(1, Math.round(hours)) * 3600_000,
        reason: reason.trim() || null,
      });
      onReserved();
    } catch (e2: any) {
      setErr(e2?.message ?? 'Reserve failed');
      setBusy(false);
    }
  };

  const input = { ...controlStyle, width: '100%' };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'color-mix(in srgb, var(--surface-canvas) 70%, transparent)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 100,
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reserve-dialog-title"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 400,
          maxWidth: 'calc(100vw - 32px)',
          background: 'var(--surface-raised)',
          border: '1px solid var(--line-menu)',
          borderRadius: 12,
          boxShadow: 'var(--shadow-menu)',
        }}
      >
        <form
          onSubmit={submit}
          style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 16 }}
        >
          <h2
            id="reserve-dialog-title"
            style={{
              margin: 0,
              fontSize: 16,
              lineHeight: '24px',
              fontWeight: 600,
              letterSpacing: '-0.32px',
              color: 'var(--text-primary)',
            }}
          >
            Reserve device
          </h2>
          <Field label="UDID">
            <input
              className="mono"
              value={udid}
              placeholder="device udid"
              onChange={(e) => setUdid(e.target.value)}
              style={input}
            />
          </Field>
          <Field label="Reserved by">
            <input
              value={who}
              placeholder="email or username"
              onChange={(e) => setWho(e.target.value)}
              style={input}
            />
          </Field>
          <Field label="Hours">
            <input
              value={String(hours)}
              placeholder="1"
              onChange={(e) => setHours(Number(e.target.value) || 1)}
              style={input}
            />
          </Field>
          <Field label="Reason (optional)">
            <input
              value={reason}
              placeholder="e.g. manual bug repro"
              onChange={(e) => setReason(e.target.value)}
              style={input}
            />
          </Field>
          {err && <FieldError>{err}</FieldError>}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 }}>
            <Btn type="button" variant="outline" size="lg" onClick={onClose}>
              Cancel
            </Btn>
            <Btn
              type="submit"
              variant="primary"
              size="lg"
              disabled={busy || !udid.trim() || !who.trim()}
            >
              {busy ? 'Reserving…' : 'Reserve'}
            </Btn>
          </div>
        </form>
      </div>
    </div>
  );
}
