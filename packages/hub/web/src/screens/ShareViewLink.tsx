import { useState, type FormEvent } from 'react';
import { createShareLink, type ApiError } from '../api';
import { Btn, controlStyle, Dialog, Field, FieldError, IconLink } from '../primitives';
import { RevealOnce } from './Account';

/** Lifetimes offered for a share link, in seconds (the Hub allows 1 minute to 24 hours). */
const LIFETIMES: [number, string][] = [
  [15 * 60, '15 minutes'],
  [60 * 60, '1 hour'],
  [8 * 60 * 60, '8 hours'],
  [24 * 60 * 60, '24 hours'],
];

const formatUntil = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

/**
 * "Share view": a time-limited, view-only link to this device's screen for anyone, no account
 * needed (ADR-0015). The link is shown once and kept nowhere.
 */
export function ShareViewLink({ udid }: { udid: string }) {
  const [open, setOpen] = useState(false);
  const [ttl, setTtl] = useState(60 * 60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(null);

  const close = () => {
    setOpen(false);
    setLink(null);
    setError(null);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const made = await createShareLink(udid, ttl);
      setLink({ url: made.url!, expiresAt: made.expiresAt });
    } catch (err) {
      setError((err as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Btn
        type="button"
        variant="secondary"
        size="md"
        icon={<IconLink size={16} />}
        onClick={() => setOpen(true)}
      >
        Share view
      </Btn>
      {open && (
        <Dialog
          title="Share a view-only link"
          width={520}
          onClose={close}
          busy={busy}
          onSubmit={link ? undefined : submit}
          actions={
            link ? undefined : (
              <>
                <Btn type="button" variant="outline" size="lg" onClick={close} disabled={busy}>
                  Cancel
                </Btn>
                <Btn type="submit" variant="primary" size="lg" disabled={busy}>
                  {busy ? 'Creating…' : 'Create link'}
                </Btn>
              </>
            )
          }
        >
          {link ? (
            <RevealOnce
              title="Share link"
              value={link.url}
              note={`Anyone with this link can watch the screen, never control it, until ${formatUntil(
                link.expiresAt,
              )}. It stops sooner if you lose access to this device. Copy it now: it is not shown again.`}
              onDone={close}
            />
          ) : (
            <>
              <p
                style={{
                  margin: 0,
                  fontSize: 14,
                  lineHeight: '20px',
                  color: 'var(--text-secondary)',
                }}
              >
                The person you send it to needs no account. They see the live screen of{' '}
                <span className="mono">{udid}</span> and cannot touch it.
              </p>
              <Field label="Link works for">
                <select
                  value={ttl}
                  onChange={(e) => setTtl(Number(e.target.value))}
                  style={controlStyle}
                >
                  {LIFETIMES.map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </select>
              </Field>
              {error && <FieldError>{error}</FieldError>}
            </>
          )}
        </Dialog>
      )}
    </>
  );
}
