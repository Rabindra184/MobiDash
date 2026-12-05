// The stub screens and the bulk-action pieces. (Devices is Devices.tsx, Nodes is Nodes.tsx.)

import { useState } from 'react';
import type { ComponentType, FormEvent } from 'react';

import {
  Status,
  IconX,
  Btn,
  EmptyState,
  IconChevRight,
  Dialog,
  Field,
  FieldError,
  controlStyle,
} from '../primitives';
import { fetchDeviceTags, setDeviceTags } from '../api';
import { runBulk } from './Reservations';
import type { BulkResult } from './Reservations';

const PAST: Record<string, string> = {
  Reserve: 'Reserved',
  Tag: 'Tagged',
  Block: 'Blocked',
  Unblock: 'Unblocked',
};

/** What a bulk action did: one ok line for the successes, one error line per refused device. */
export const BulkResults = ({
  action,
  results,
  onDismiss,
}: {
  action: string;
  results: BulkResult[];
  onDismiss: () => void;
}) => {
  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  return (
    <div
      role="status"
      style={{
        padding: '8px 6px 8px 12px',
        border: '1px solid var(--line)',
        borderRadius: 6,
        display: 'flex',
        gap: 12,
        alignItems: 'flex-start',
        flex: 'none',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 0 }}>
        {ok.length > 0 && (
          <Status tone="ok" size="sm">
            {PAST[action] ?? action} {ok.length} of {results.length}{' '}
            {results.length === 1 ? 'device' : 'devices'}
            {ok.length <= 3 ? `: ${ok.map((r) => r.label).join(', ')}` : ''}
          </Status>
        )}
        {failed.map((r, i) => (
          <FieldError key={`${r.label}-${i}`}>
            {r.label}: {r.message}
          </FieldError>
        ))}
      </div>
      <Btn variant="secondary" size="sm" onClick={onDismiss}>
        Dismiss
      </Btn>
    </div>
  );
};

/**
 * Adds and removes tags on the selected devices. The Hub's route replaces a device's whole list,
 * so each device's current tags are read first and only the named ones change.
 */
export const TagDialog = ({
  devices,
  onClose,
  onDone,
}: {
  devices: { id: string; name: string; tags: string[] }[];
  onClose: () => void;
  onDone: (results: BulkResult[]) => void;
}) => {
  const [text, setText] = useState('');
  const [remove, setRemove] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const add = [
    ...new Set(
      text
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
  // Every tag any selected device has, so one can be taken off all of them at once.
  const present = [...new Set(devices.flatMap((d) => d.tags))].sort();
  const changed = add.length > 0 || remove.size > 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!changed) return;
    setBusy(true);
    const results = await runBulk(
      devices,
      (d) => d.name,
      async (d) => {
        const current = await fetchDeviceTags(d.id);
        await setDeviceTags(d.id, [...new Set([...current.filter((t) => !remove.has(t)), ...add])]);
      },
    );
    onDone(results);
  };

  return (
    <Dialog
      title={`Tags of ${devices.length === 1 ? devices[0].name : `${devices.length} devices`}`}
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn type="submit" variant="primary" size="lg" disabled={busy || !changed}>
            {busy ? 'Saving…' : 'Save tags'}
          </Btn>
        </>
      }
    >
      {present.length > 0 && (
        <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
          <legend style={{ fontSize: 14, lineHeight: '20px', fontWeight: 500, marginBottom: 6 }}>
            Current tags
          </legend>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {present.map((t) => {
              const off = remove.has(t);
              return (
                <button
                  key={t}
                  type="button"
                  aria-pressed={off}
                  onClick={() =>
                    setRemove((r) => {
                      const n = new Set(r);
                      if (off) n.delete(t);
                      else n.add(t);
                      return n;
                    })
                  }
                  title={off ? `Keep ${t}` : `Remove ${t}`}
                  className="inline-flex items-center gap-1 h-6 px-2 rounded border border-line text-xs hover:border-line-strong"
                  style={{
                    color: off ? 'var(--text-muted)' : 'var(--text-secondary)',
                    textDecoration: off ? 'line-through' : undefined,
                  }}
                >
                  {t}
                  <IconX size={12} />
                </button>
              );
            })}
          </div>
          <span
            style={{ display: 'block', marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }}
          >
            {remove.size > 0
              ? `${remove.size} to remove. Select one again to keep it.`
              : 'Select a tag to remove it.'}
          </span>
        </fieldset>
      )}
      <Field label="Add tags" help="Comma-separated. Each device keeps the tags not removed above.">
        <input
          value={text}
          placeholder="e.g. smoke, lab-2"
          onChange={(e) => setText(e.target.value)}
          style={{ ...controlStyle, width: '100%' }}
        />
      </Field>
    </Dialog>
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
  /** Returns to the Overview; without it the button is not shown. */
  onBack?: () => void;
}

export const StubScreen = ({ icon, title, note, onBack }: StubScreenProps) => (
  <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 40 }}>
    <EmptyState
      icon={icon}
      title={title}
      note={note}
      action={
        onBack && (
          <Btn
            variant="outline"
            size="sm"
            onClick={onBack}
            icon={<IconChevRight size={16} style={{ transform: 'rotate(180deg)' }} />}
          >
            Back to Overview
          </Btn>
        )
      }
    />
  </div>
);
