import { useEffect, useState } from 'react';
import {
  Btn,
  Panel,
  Tag,
  Platform as PlatformBadge,
  IconReserve,
  IconPlus,
  LoadError,
} from '../primitives';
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
    <div style={{ flex: 1, overflow: 'auto', padding: 16 }}>
      <Panel
        title="Reservations"
        subtitle={loading ? 'Loading…' : `${reservations.length} active`}
        right={
          canReserve ? (
            <Btn
              variant="primary"
              size="sm"
              icon={<IconPlus size={12} />}
              onClick={() => setDialogOpen(true)}
            >
              Reserve device
            </Btn>
          ) : undefined
        }
      >
        {error && <LoadError error={error} />}
        {actionErr && (
          <div style={{ padding: '6px 16px', color: 'var(--fail)', fontSize: 12 }}>{actionErr}</div>
        )}
        {!loading && reservations.length === 0 && (
          <div
            style={{
              padding: 24,
              color: 'var(--fg-3)',
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <IconReserve size={24} />
            <div>No active reservations.</div>
          </div>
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
    </div>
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
  const cell: React.CSSProperties = {
    padding: '8px 12px',
    borderBottom: '1px solid var(--line-1)',
    fontSize: 12,
    color: 'var(--fg-1)',
  };
  const header: React.CSSProperties = {
    ...cell,
    color: 'var(--fg-3)',
    fontWeight: 500,
    background: 'var(--bg-1)',
    position: 'sticky',
    top: 0,
  };
  return (
    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
      <thead>
        <tr>
          <th style={{ ...header, textAlign: 'left' }}>Device</th>
          <th style={{ ...header, textAlign: 'left' }}>Reserved by</th>
          <th style={{ ...header, textAlign: 'left' }}>Remaining</th>
          <th style={{ ...header, textAlign: 'left' }}>Reason</th>
          <th style={{ ...header, textAlign: 'right', width: 120 }}></th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.udid}>
            <td style={cell}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {r.platform && <PlatformBadge os={r.platform} />}
                <span style={{ color: 'var(--fg-0)', fontFamily: 'var(--font-mono)' }}>
                  {r.name}
                </span>
                {r.version && <Tag tone="muted">{r.version}</Tag>}
              </div>
            </td>
            <td style={cell}>{r.reservedBy}</td>
            <td style={{ ...cell, color: r.remainingMs < 300000 ? 'var(--warn)' : 'var(--fg-1)' }}>
              {formatRemaining(r.remainingMs)}
            </td>
            <td style={{ ...cell, color: 'var(--fg-2)' }}>{r.reservationReason ?? '—'}</td>
            <td style={{ ...cell, textAlign: 'right' }}>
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

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 100,
      }}
    >
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        style={{
          background: 'var(--bg-1)',
          border: '1px solid var(--line-1)',
          borderRadius: 8,
          padding: 20,
          width: 400,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
        }}
      >
        <div style={{ fontSize: 14, color: 'var(--fg-0)', fontWeight: 600 }}>Reserve device</div>
        <Field label="UDID">
          <BoxInput value={udid} onChange={setUdid} placeholder="device udid" />
        </Field>
        <Field label="Reserved by">
          <BoxInput value={who} onChange={setWho} placeholder="email or username" />
        </Field>
        <Field label="Hours">
          <BoxInput
            value={String(hours)}
            onChange={(v) => setHours(Number(v) || 1)}
            placeholder="1"
          />
        </Field>
        <Field label="Reason (optional)">
          <BoxInput value={reason} onChange={setReason} placeholder="e.g. manual bug repro" />
        </Field>
        {err && <div style={{ color: 'var(--fail)', fontSize: 12 }}>{err}</div>}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4 }}>
          <Btn variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Btn>
          <Btn variant="primary" size="sm" disabled={busy || !udid.trim() || !who.trim()}>
            {busy ? 'Reserving…' : 'Reserve'}
          </Btn>
        </div>
      </form>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        fontSize: 11,
        color: 'var(--fg-2)',
      }}
    >
      {label}
      {children}
    </label>
  );
}

function BoxInput({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      style={{
        background: 'var(--bg-2-solid)',
        border: '1px solid var(--line-1)',
        borderRadius: 5,
        color: 'var(--fg-0)',
        padding: '7px 10px',
        fontSize: 12,
        fontFamily: 'var(--font-mono)',
        outline: 'none',
      }}
    />
  );
}
