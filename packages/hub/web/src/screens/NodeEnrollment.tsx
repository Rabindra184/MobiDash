// Node enrollment tokens (ADR-0016), shown on the Nodes screen to whoever holds `nodes:enroll`
// (organisation admins). A token is a secret shown once: it lives in the dialog's state only and
// goes when the dialog closes. It is never put in a URL, in storage or in a command.

import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import {
  Btn,
  Dialog,
  EmptyState,
  ErrorBanner,
  Field,
  FieldError,
  IconPlus,
  Panel,
  Skeleton,
  Status,
  controlStyle,
} from '../primitives';
import { useResource } from '../api';
import {
  createEnrollmentToken,
  fetchEnrollmentTokens,
  plainFailure,
  revokeEnrollmentToken,
} from '../adminApi';
import {
  DEFAULT_EXPIRY_MINUTES,
  EXPIRY_CHOICES,
  MAX_TOKEN_NAME,
  createTokenBody,
  installCommands,
  isSpent,
  tokenState,
  type CreatedEnrollmentToken,
  type EnrollmentToken,
} from '../enrollmentModel';
import { useMe } from '../LoginGate';
import type { DashboardNode } from '../types';
import { CopyButton, RevealOnce, fmtDate, sectionStyle } from './Account';
import { stickyTh } from './Sessions';

const caption: CSSProperties = { fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' };
const body: CSSProperties = { fontSize: 14, lineHeight: '20px', color: 'var(--text-secondary)' };
const dash = <span style={{ color: 'var(--text-muted)' }}>—</span>;

/** The enrollment tokens of this organisation. Renders nothing without `nodes:enroll`. */
export function EnrollmentTokens({
  nodes,
  createSignal = 0,
}: {
  nodes: readonly DashboardNode[];
  /** A page's own "Enroll a Node" button counts this up to open the new-token dialog. */
  createSignal?: number;
}) {
  const { can } = useMe();
  const allowed = can('nodes:enroll');
  const {
    data: tokens,
    loading,
    error,
    refetch,
  } = useResource(fetchEnrollmentTokens, { enabled: allowed, pollMs: 10_000 });
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (createSignal > 0 && allowed) setCreating(true);
  }, [createSignal, allowed]);
  const [revoking, setRevoking] = useState<EnrollmentToken | null>(null);
  const [showSpent, setShowSpent] = useState(false);

  const nodeNames = useMemo(() => new Map(nodes.map((n) => [n.id, n.host])), [nodes]);
  const spent = tokens.filter(isSpent).length;
  const shown = showSpent ? tokens : tokens.filter((t) => !isSpent(t));

  if (!allowed) return null;

  return (
    <Panel
      title="Enrollment tokens"
      subtitle="Each token enrolls one Node into this organisation, once."
      style={{ ...sectionStyle, maxHeight: '45%' }}
      bodyStyle={{ overflow: 'auto' }}
      noPad
      right={
        <>
          {spent > 0 && (
            <Btn
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowSpent((s) => !s)}
            >
              {showSpent ? 'Hide used and expired' : `Show used and expired (${spent})`}
            </Btn>
          )}
          <Btn
            type="button"
            variant="primary"
            size="sm"
            icon={<IconPlus size={16} />}
            onClick={() => setCreating(true)}
          >
            New token
          </Btn>
        </>
      }
    >
      {error ? (
        <div style={{ padding: 16 }}>
          {error && (error as { status?: number }).status === 404 ? (
            <FieldError style={{ fontSize: 14, lineHeight: '20px' }}>
              This Hub does not serve enrollment tokens (it answered 404).
            </FieldError>
          ) : (
            <ErrorBanner
              title="Could not load enrollment tokens"
              error={plainFailure(error, 'enrollment tokens')}
              onRetry={refetch}
            />
          )}
        </div>
      ) : loading && tokens.length === 0 ? (
        <div
          aria-busy="true"
          aria-label="Loading enrollment tokens"
          style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}
        >
          {[0, 1].map((i) => (
            <Skeleton key={i} height={20} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <EmptyState
          compact
          title="No active enrollment tokens"
          note="Create a token, then run the installer on the machine the phones are plugged into."
          action={
            <Btn type="button" variant="outline" size="sm" onClick={() => setCreating(true)}>
              New token
            </Btn>
          }
        />
      ) : (
        <table className="ds-table">
          <thead>
            <tr>
              {['Name', 'State', 'Expires', 'Used by', 'Created'].map((h) => (
                <th key={h} scope="col" style={stickyTh}>
                  {h}
                </th>
              ))}
              <th scope="col" style={stickyTh}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((t) => {
              const state = tokenState(t.state);
              return (
                <tr key={t.id}>
                  <td className="primary">{t.name}</td>
                  <td>
                    <Status tone={state.tone} size="sm">
                      {state.label}
                    </Status>
                  </td>
                  <td className="tabnum">{fmtDate(t.expiresAt)}</td>
                  <td>
                    {t.usedByNodeId ? (
                      <>
                        <span className="mono">
                          {nodeNames.get(t.usedByNodeId) ?? t.usedByNodeId}
                        </span>
                        {t.usedAt && <div style={caption}>{fmtDate(t.usedAt)}</div>}
                      </>
                    ) : (
                      dash
                    )}
                  </td>
                  <td className="tabnum">{fmtDate(t.createdAt)}</td>
                  <td className="actions">
                    {t.state === 'active' && (
                      <Btn type="button" variant="danger" size="sm" onClick={() => setRevoking(t)}>
                        Revoke
                      </Btn>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {creating && (
        <NewTokenDialog
          onCreated={refetch}
          onClose={() => {
            setCreating(false);
            refetch();
          }}
        />
      )}
      {revoking && (
        <RevokeTokenDialog
          token={revoking}
          onClose={() => {
            setRevoking(null);
            refetch();
          }}
        />
      )}
    </Panel>
  );
}

/** A command on one line with its own copy button. */
function Command({ id, label, text }: { id: string; label: string; text: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={caption}>{label}</span>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <code
          id={id}
          style={{
            flex: 1,
            minWidth: 0,
            padding: '8px 12px',
            background: 'var(--surface-inset)',
            borderRadius: 6,
            color: 'var(--text-primary)',
            fontSize: 13,
            lineHeight: '20px',
            fontFamily: 'var(--font-mono)',
            wordBreak: 'break-all',
          }}
        >
          {text}
        </code>
        <CopyButton text={text} targetId={id} />
      </div>
    </div>
  );
}

/**
 * Two steps in one dialog: name and lifetime, then the token (once) with how to use it. The
 * created token is state of this component only, so closing the dialog drops it.
 */
function NewTokenDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('');
  const [minutes, setMinutes] = useState(DEFAULT_EXPIRY_MINUTES);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedEnrollmentToken | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      setCreated(await createEnrollmentToken(createTokenBody(name, minutes)));
      onCreated();
    } catch (e2) {
      // Only the Hub's message: never the request, which is all this dialog knows of a token.
      setErr(plainFailure(e2, 'enrollment tokens'));
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    const commands = installCommands(window.location.origin);
    return (
      // `busy` here means only the Done button closes it: a stray click must not lose the token.
      // Its own key, so it mounts afresh and takes focus (the form's buttons are gone).
      <Dialog key="reveal" title="Enroll a Node" width={640} onClose={onClose} busy>
        <RevealOnce
          title={`Enrollment token “${created.name}”`}
          value={created.token}
          note={`Copy it now: it is not shown again. It enrolls one Node, and stops working at ${fmtDate(created.expiresAt)}.`}
          onDone={onClose}
        />
        <div style={body}>
          On the machine the phones are plugged into, run the installer and paste the token when it
          asks (the input is hidden). The token is never given on the command line.
        </div>
        <Command id="enroll-linux" label="Linux, as root" text={commands.linux} />
        <Command
          id="enroll-macos"
          label="macOS, as the user who is logged in at the Mac (no sudo)"
          text={commands.macos}
        />
        <Command
          id="enroll-file"
          label="Without a terminal: put the token in a file only you can read, in place of FILE"
          text={commands.unattended}
        />
        <div style={caption}>
          The address is the one this dashboard is open on. Use the Hub’s Node listener instead if
          it has one (mutual TLS, another port). Getting{' '}
          <span className="mono">install-node.sh</span> and its other options:{' '}
          <span className="mono">docs/node-install.md</span>.
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      title="New enrollment token"
      width={440}
      onClose={onClose}
      busy={busy}
      onSubmit={submit}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            Cancel
          </Btn>
          <Btn type="submit" variant="primary" size="lg" disabled={busy}>
            {busy ? 'Creating…' : 'Create token'}
          </Btn>
        </>
      }
    >
      <Field
        label="Name"
        help="Optional. Says what the token was for, in this list and the audit log."
      >
        <input
          value={name}
          maxLength={MAX_TOKEN_NAME}
          placeholder="lab-mac-3"
          onChange={(e) => setName(e.target.value)}
          style={{ ...controlStyle, width: '100%' }}
        />
      </Field>
      <Field label="Valid for" help="An unused token stops working after this.">
        <select
          value={minutes}
          onChange={(e) => setMinutes(Number(e.target.value))}
          style={{ ...controlStyle, width: '100%' }}
        >
          {EXPIRY_CHOICES.map((c) => (
            <option key={c.minutes} value={c.minutes}>
              {c.label}
            </option>
          ))}
        </select>
      </Field>
      {err && <FieldError>{err}</FieldError>}
    </Dialog>
  );
}

function RevokeTokenDialog({ token, onClose }: { token: EnrollmentToken; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setErr(null);
    try {
      await revokeEnrollmentToken(token.id);
      onClose();
    } catch (e) {
      const status = (e as { status?: number }).status;
      setErr(
        status === 409
          ? 'This token was already used or revoked.'
          : status === 404
            ? 'This token no longer exists.'
            : plainFailure(e, 'enrollment tokens'),
      );
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="Revoke enrollment token?"
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <Btn type="button" variant="outline" size="lg" onClick={onClose} disabled={busy}>
            {err ? 'Close' : 'Cancel'}
          </Btn>
          <Btn
            type="button"
            variant="destructive"
            size="lg"
            onClick={() => void confirm()}
            disabled={busy || !!err}
          >
            {busy ? 'Revoking…' : 'Revoke token'}
          </Btn>
        </>
      }
    >
      <div style={body}>
        <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{token.name}</span> will no
        longer enroll a Node. A Node that already enrolled is not affected.
      </div>
      {err && <FieldError>{err}</FieldError>}
    </Dialog>
  );
}
