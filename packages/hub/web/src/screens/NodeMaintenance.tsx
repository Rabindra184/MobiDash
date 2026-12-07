// Draining and revoking one Node (docs/adr/0063), in its drawer on the Nodes page.

import { useState } from 'react';
import { changeNode, type NodeChange } from '../api';
import { Btn, Dialog, ErrorBanner, Input } from '../primitives';
import type { DashboardNode } from '../types';

/** What a Node's maintenance state is called in the list and the drawer; null for none. */
export function maintenanceLabel(node: DashboardNode): string | null {
  if (node.revoked_at) return 'Revoked';
  if (!node.drained_at) return null;
  return node.drained ? 'Drained' : 'Draining';
}

export function NodeMaintenance({
  node,
  onChanged,
}: {
  node: DashboardNode;
  onChanged: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [confirming, setConfirming] = useState(false);

  const run = async (change: NodeChange) => {
    setBusy(true);
    setError(null);
    try {
      await changeNode(node.id, change, reason.trim() || undefined);
      setReason('');
      setConfirming(false);
      onChanged();
    } catch (err) {
      setError(err as Error);
    } finally {
      setBusy(false);
    }
  };

  const note = node.revoked_at
    ? 'This Node was revoked. Restore it before enrolling it again with a new token.'
    : !node.drained_at
      ? 'Drain it before maintenance: running sessions finish, nothing new is granted.'
      : node.drained
        ? 'Nothing is held on it. It is safe to take down.'
        : 'Waiting for what is already held. Nothing new is granted.';

  return (
    <section>
      <h3 className="m-0 text-sm font-semibold text-ink">Maintenance</h3>
      <p className="m-0 mt-2 text-sm text-text-secondary">{note}</p>
      {node.drain_reason && !node.revoked_at && (
        <p className="m-0 mt-1 text-sm text-text-muted">Reason: {node.drain_reason}</p>
      )}
      {error && <ErrorBanner error={error} />}
      {!node.revoked_at && !node.drained_at && (
        <Input
          aria-label="Reason for draining"
          placeholder="Reason (optional)"
          value={reason}
          maxLength={200}
          onChange={(e) => setReason(e.target.value)}
          style={{ marginTop: 8, width: '100%' }}
        />
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        {node.revoked_at ? (
          <Btn variant="outline" size="sm" disabled={busy} onClick={() => run('restore')}>
            Restore
          </Btn>
        ) : (
          <>
            <Btn
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => run(node.drained_at ? 'undrain' : 'drain')}
            >
              {node.drained_at ? 'Stop draining' : 'Drain'}
            </Btn>
            <Btn variant="danger" size="sm" disabled={busy} onClick={() => setConfirming(true)}>
              Revoke
            </Btn>
          </>
        )}
      </div>
      {confirming && (
        <Dialog
          title={`Revoke ${node.host}?`}
          onClose={() => setConfirming(false)}
          busy={busy}
          actions={
            <>
              <Btn variant="outline" size="lg" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </Btn>
              <Btn variant="destructive" size="lg" disabled={busy} onClick={() => run('revoke')}>
                {busy ? 'Revoking…' : 'Revoke Node'}
              </Btn>
            </>
          }
        >
          <p className="m-0 text-sm text-text-secondary">
            Its connection is cut and every session and reservation on its devices ends now. It
            cannot come back until you restore it and enroll it again.
          </p>
        </Dialog>
      )}
    </section>
  );
}
