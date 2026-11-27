import { useState } from 'react';
import type { FormEvent } from 'react';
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
  Dialog,
} from '../primitives';
import { Page, sectionStyle } from './Account';
import { useMe } from '../LoginGate';
import { fetchReservations, reserveDevice, releaseReservation, useResource } from '../api';
import type { ApiError } from '../api';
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
            style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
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

/** One device's outcome in a bulk action. */
export interface BulkResult {
  label: string;
  ok: boolean;
  message?: string;
}

/** The Hub's reason for a refused device change, with the permission a 403 names. */
export function bulkErrorText(err: unknown): string {
  const e = err as ApiError | null;
  if (e?.status === 403) {
    return e.permission ? `Forbidden: needs ${e.permission}` : `Forbidden: ${e.message}`;
  }
  if (e?.status === 409) return `Refused while leased or reserved: ${e.message}`;
  return e?.message || 'Request failed';
}

/** Runs `fn` for each target at once and reports every target's outcome. */
export async function runBulk<T>(
  targets: T[],
  label: (t: T) => string,
  fn: (t: T) => Promise<unknown>,
): Promise<BulkResult[]> {
  const settled = await Promise.allSettled(targets.map((t) => fn(t)));
  return settled.map((r, i) =>
    r.status === 'fulfilled'
      ? { label: label(targets[i]), ok: true }
      : { label: label(targets[i]), ok: false, message: bulkErrorText(r.reason) },
  );
}

export interface ReserveDialogProps {
  onClose: () => void;
  onReserved: () => void;
  /**
   * Devices chosen elsewhere (the Devices selection). The UDID and owner fields are then hidden:
   * the Hub makes the caller the owner. Each device is reserved separately.
   */
  devices?: { udid: string; name: string }[];
  /** With `devices`: every device's outcome, reported before `onReserved`. */
  onResults?: (results: BulkResult[]) => void;
}

export function ReserveDialog({ onClose, onReserved, devices, onResults }: ReserveDialogProps) {
  const { me } = useMe();
  const preset = devices && devices.length > 0 ? devices : null;
  const [udid, setUdid] = useState('');
  const [who, setWho] = useState('');
  const [hours, setHours] = useState<number>(1);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const ready = preset ? true : !!udid.trim() && !!who.trim();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setErr(null);
    const body = {
      // The Hub ignores this and records the caller; the type still asks for it.
      reservedBy: preset ? (me.email ?? me.actor.id) : who.trim(),
      duration: Math.max(1, Math.round(hours)) * 3600_000,
      reason: reason.trim() || null,
    };
    if (preset) {
      const results = await runBulk(
        preset,
        (d) => d.name,
        (d) => reserveDevice(d.udid, body),
      );
      onResults?.(results);
      onReserved();
      return;
    }
    try {
      await reserveDevice(udid.trim(), body);
      onReserved();
    } catch (e2: any) {
      setErr(e2?.message ?? 'Reserve failed');
      setBusy(false);
    }
  };

  const input = { ...controlStyle, width: '100%' };

  return (
    <Dialog
      title={
        preset
          ? `Reserve ${preset.length === 1 ? preset[0].name : `${preset.length} devices`}`
          : 'Reserve device'
      }
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn type="submit" variant="primary" size="lg" disabled={busy || !ready}>
            {busy ? 'Reserving…' : 'Reserve'}
          </Btn>
        </>
      }
    >
      {preset ? (
        <div style={{ fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' }}>
          Reserved for you. Each device is reserved on its own; one that is busy or already reserved
          is reported and the rest go ahead.
        </div>
      ) : (
        <>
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
        </>
      )}
      <Field label="Hours">
        <input
          value={String(hours)}
          placeholder="1"
          inputMode="numeric"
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
    </Dialog>
  );
}
