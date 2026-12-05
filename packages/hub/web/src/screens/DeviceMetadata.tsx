// The metadata people keep on a device (ADR-0020): shown as name and value rows, edited in place
// with `devices:maintain`. Limits are checked before sending (metadataModel.ts).

import { useState } from 'react';
import type { FormEvent } from 'react';
import { Btn, FieldError } from '../primitives';
import { replaceDeviceMetadata } from '../api';
import { metadataFromRows, rowsFromMetadata, type MetadataRow } from '../metadataModel';
import { compactFieldStyle } from './Account';

export function DeviceMetadata({
  deviceId,
  metadata,
  editable,
  onSaved,
}: {
  deviceId: string;
  metadata: Record<string, string>;
  editable: boolean;
  onSaved: () => void;
}) {
  const [rows, setRows] = useState<MetadataRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const stored = rowsFromMetadata(metadata);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!rows) return;
    const built = metadataFromRows(rows);
    if ('error' in built) {
      setErr(built.error);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await replaceDeviceMetadata(deviceId, built.metadata);
      setRows(null);
      onSaved();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!rows) {
    return (
      <div className="flex flex-col gap-2">
        {stored.length === 0 ? (
          <span className="text-xs text-text-muted">None kept.</span>
        ) : (
          <dl className="m-0">
            {stored.map((r) => (
              <div
                key={r.key}
                className="flex items-baseline justify-between gap-3 border-b border-line py-1.5 last:border-b-0"
              >
                <dt className="text-sm text-text-muted">{r.key}</dt>
                <dd className="m-0 break-all text-sm text-ink">{r.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {editable && (
          <div>
            <Btn
              variant="outline"
              size="sm"
              onClick={() => {
                setErr(null);
                setRows(stored.length ? stored : [{ key: '', value: '' }]);
              }}
            >
              Edit metadata
            </Btn>
          </div>
        )}
      </div>
    );
  }

  const change = (i: number, patch: Partial<MetadataRow>) =>
    setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <form onSubmit={save} className="flex flex-col gap-2" aria-label="Edit metadata">
      {rows.map((r, i) => (
        <div key={i} className="flex gap-2">
          <input
            aria-label={`Name ${i + 1}`}
            placeholder="Name, e.g. shelf"
            value={r.key}
            onChange={(e) => change(i, { key: e.target.value })}
            style={{ ...compactFieldStyle, width: '40%' }}
          />
          <input
            aria-label={`Value ${i + 1}`}
            placeholder="Value"
            value={r.value}
            onChange={(e) => change(i, { value: e.target.value })}
            style={{ ...compactFieldStyle, flex: 1, minWidth: 0 }}
          />
          <Btn
            type="button"
            variant="secondary"
            size="sm"
            title="Remove this row"
            onClick={() => setRows(rows.filter((_, j) => j !== i))}
          >
            Remove
          </Btn>
        </div>
      ))}
      {err && <FieldError>{err}</FieldError>}
      <div className="flex gap-2">
        <Btn
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => setRows([...rows, { key: '', value: '' }])}
        >
          Add a row
        </Btn>
        <span className="flex-1" />
        <Btn type="button" variant="secondary" size="sm" onClick={() => setRows(null)}>
          Cancel
        </Btn>
        <Btn variant="primary" size="sm" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </Btn>
      </div>
    </form>
  );
}
