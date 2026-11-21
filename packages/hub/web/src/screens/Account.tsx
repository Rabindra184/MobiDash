// Account: who you are, change password, and your own API keys.
// The key/link widgets here are shared with the Organisation screen.

import { useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import { Btn, LoadError, Panel, Tag, IconCopy, IconPlus } from '../primitives';
import {
  changePassword,
  createApiKey,
  fetchApiKeys,
  revokeApiKey,
  useResource,
  type ApiError,
  type ApiKeyRecord,
  type CreatedKey,
} from '../api';
import { useMe } from '../LoginGate';
import { roleLabel } from '../shell';

// ───────── Shared bits ─────────
export const fieldStyle: CSSProperties = {
  height: 30,
  padding: '0 10px',
  background: 'var(--bg-2-solid)',
  border: '1px solid var(--line-1)',
  borderRadius: 5,
  color: 'var(--fg-0)',
  fontSize: 12,
  outline: 'none',
};

export const cell: CSSProperties = {
  padding: '8px 12px',
  borderBottom: '1px solid var(--line-1)',
  fontSize: 12,
  color: 'var(--fg-1)',
  verticalAlign: 'middle',
};

export const headCell: CSSProperties = {
  ...cell,
  color: 'var(--fg-3)',
  fontWeight: 500,
  background: 'var(--bg-1)',
  textAlign: 'left',
};

export const errorLine: CSSProperties = { color: 'var(--fail)', fontSize: 12 };

export const fmtDate = (v: string | null | undefined): string =>
  v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';

export const errText = (err: unknown): string => (err as ApiError)?.message ?? String(err);

export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={{ fontSize: 11, color: 'var(--fg-2)' }}>{label}</span>
      {children}
    </label>
  );
}

/** Copies `text`; falls back to selecting it when the clipboard API is unavailable (plain HTTP). */
function CopyButton({ text, targetId }: { text: string; targetId: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      const el = document.getElementById(targetId);
      if (el) window.getSelection()?.selectAllChildren(el);
    }
  };
  return (
    <Btn variant="secondary" size="sm" icon={<IconCopy size={11} />} onClick={() => void copy()}>
      {copied ? 'Copied' : 'Copy'}
    </Btn>
  );
}

/**
 * A secret or one-time link shown exactly once. It lives only in the caller's state, which is
 * dropped on Done; nothing is stored.
 */
export function RevealOnce({
  title,
  value,
  note,
  onDone,
}: {
  title: string;
  value: string;
  note: string;
  onDone: () => void;
}) {
  const id = `reveal-${title.replace(/\W+/g, '-')}`;
  return (
    <div
      role="status"
      style={{
        margin: '0 0 12px',
        padding: 12,
        border: '1px solid var(--acc-600)55',
        background: 'var(--acc-900)33',
        borderRadius: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ fontSize: 12, color: 'var(--fg-0)', fontWeight: 500 }}>{title}</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <code
          id={id}
          style={{
            flex: 1,
            padding: '6px 10px',
            background: 'var(--bg-2-solid)',
            border: '1px solid var(--line-1)',
            borderRadius: 5,
            color: 'var(--fg-0)',
            fontSize: 12,
            fontFamily: 'var(--font-mono)',
            wordBreak: 'break-all',
            userSelect: 'all',
          }}
        >
          {value}
        </code>
        <CopyButton text={value} targetId={id} />
        <Btn variant="outline" size="sm" onClick={onDone}>
          Done
        </Btn>
      </div>
      <div style={{ fontSize: 11, color: 'var(--warn)' }}>{note}</div>
    </div>
  );
}

const EXPIRY_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['', 'Never'],
  ['7', '7 days'],
  ['30', '30 days'],
  ['90', '90 days'],
  ['365', '1 year'],
];

/**
 * Name, scopes (all, or a subset of what the creator holds) and expiry for a new key. The Hub
 * refuses a key that grants more than its creator.
 */
export function CreateKeyForm({
  permissions,
  serviceAccountId,
  onCreated,
}: {
  permissions: readonly string[];
  serviceAccountId?: string;
  onCreated: (created: CreatedKey) => void;
}) {
  const [name, setName] = useState('');
  const [allScopes, setAllScopes] = useState(true);
  const [scopes, setScopes] = useState<Set<string>>(new Set());
  const [days, setDays] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    if (!allScopes && scopes.size === 0) {
      setError('Pick at least one permission, or All.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await createApiKey({
        name: name.trim(),
        scopes: allScopes ? 'all' : [...scopes],
        ...(days
          ? { expiresAt: new Date(Date.now() + Number(days) * 86_400_000).toISOString() }
          : {}),
        ...(serviceAccountId ? { serviceAccountId } : {}),
      });
      setName('');
      setScopes(new Set());
      setAllScopes(true);
      onCreated(created);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (perm: string) =>
    setScopes((prev) => {
      const next = new Set(prev);
      if (next.has(perm)) next.delete(perm);
      else next.add(perm);
      return next;
    });

  return (
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <Labeled label="Key name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. CI pipeline"
            style={{ ...fieldStyle, width: 220 }}
          />
        </Labeled>
        <Labeled label="Expires">
          <select value={days} onChange={(e) => setDays(e.target.value)} style={fieldStyle}>
            {EXPIRY_OPTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Labeled>
        <Btn
          variant="primary"
          size="md"
          icon={<IconPlus size={12} />}
          disabled={busy || !name.trim()}
        >
          {busy ? 'Creating…' : 'Create key'}
        </Btn>
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11.5 }}>
        <label style={{ display: 'flex', gap: 5, alignItems: 'center', color: 'var(--fg-1)' }}>
          <input
            type="checkbox"
            checked={allScopes}
            onChange={(e) => setAllScopes(e.target.checked)}
          />
          All of the owner&rsquo;s permissions
        </label>
        {!allScopes &&
          permissions.map((perm) => (
            <label
              key={perm}
              style={{ display: 'flex', gap: 5, alignItems: 'center', color: 'var(--fg-2)' }}
            >
              <input type="checkbox" checked={scopes.has(perm)} onChange={() => toggle(perm)} />
              <code style={{ fontFamily: 'var(--font-mono)' }}>{perm}</code>
            </label>
          ))}
      </div>
      {error && <div style={errorLine}>{error}</div>}
    </form>
  );
}

const keyStatus = (k: ApiKeyRecord): { label: string; tone: 'accent' | 'muted' } => {
  if (k.revokedAt) return { label: 'revoked', tone: 'muted' };
  if (k.expiresAt && new Date(k.expiresAt).getTime() <= Date.now()) {
    return { label: 'expired', tone: 'muted' };
  }
  return { label: 'active', tone: 'accent' };
};

/** Keys with revoke. `ownerName` adds an Owner column (organisation view). */
export function KeyTable({
  keys,
  onRevoked,
  ownerName,
}: {
  keys: ApiKeyRecord[];
  onRevoked: () => void;
  ownerName?: (k: ApiKeyRecord) => string;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const revoke = async (k: ApiKeyRecord) => {
    if (!window.confirm(`Revoke the key "${k.name}"? Anything using it stops working.`)) return;
    setBusy(k.id);
    setError(null);
    try {
      await revokeApiKey(k.id);
      onRevoked();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  if (keys.length === 0) {
    return <div style={{ padding: 16, fontSize: 12, color: 'var(--fg-3)' }}>No API keys.</div>;
  }
  return (
    <>
      {error && <div style={{ ...errorLine, padding: '6px 12px' }}>{error}</div>}
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={headCell}>Name</th>
            {ownerName && <th style={headCell}>Owner</th>}
            <th style={headCell}>Key</th>
            <th style={headCell}>Scopes</th>
            <th style={headCell}>Last used</th>
            <th style={headCell}>Expires</th>
            <th style={headCell}>Status</th>
            <th style={{ ...headCell, width: 90 }} />
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => {
            const st = keyStatus(k);
            return (
              <tr key={k.id}>
                <td style={{ ...cell, color: 'var(--fg-0)' }}>{k.name}</td>
                {ownerName && <td style={cell}>{ownerName(k)}</td>}
                <td style={{ ...cell, fontFamily: 'var(--font-mono)', color: 'var(--fg-2)' }}>
                  xk_{k.prefix}_…
                </td>
                <td style={{ ...cell, fontSize: 11 }}>
                  {k.scopes === 'all' ? 'all' : k.scopes.join(', ')}
                </td>
                <td style={cell}>{fmtDate(k.lastUsedAt)}</td>
                <td style={cell}>{k.expiresAt ? fmtDate(k.expiresAt) : 'never'}</td>
                <td style={cell}>
                  <Tag tone={st.tone}>{st.label}</Tag>
                </td>
                <td style={{ ...cell, textAlign: 'right' }}>
                  {st.label === 'active' && (
                    <Btn
                      variant="danger"
                      size="sm"
                      disabled={busy === k.id}
                      onClick={() => void revoke(k)}
                    >
                      {busy === k.id ? '…' : 'Revoke'}
                    </Btn>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

export const NEW_KEY_NOTE =
  'Copy it now: this is the only time the key is shown. The Hub keeps only its hash.';

// ───────── Screen ─────────
export const AccountScreen = () => {
  const { me, mode, can } = useMe();
  const isUser = me.actor.type === 'user';
  const ownsKeys = me.actor.type === 'user' || me.actor.type === 'service_account';
  const canKeys = ownsKeys && (can('keys:manage_own') || can('keys:manage'));

  return (
    <div
      style={{
        flex: 1,
        overflow: 'auto',
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
      }}
    >
      <Panel title="Profile" subtitle="Who this browser is signed in as">
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '140px 1fr',
            gap: '8px 12px',
            fontSize: 12,
          }}
        >
          <span style={{ color: 'var(--fg-3)' }}>Signed in as</span>
          <span style={{ color: 'var(--fg-0)' }}>
            {me.email ?? (me.actor.type === 'bootstrap' ? 'Bootstrap administrator' : me.actor.id)}
          </span>
          <span style={{ color: 'var(--fg-3)' }}>Method</span>
          <span>
            {mode === 'cookie' ? 'Password' : mode === 'key' ? 'API key' : 'Open dev mode'}
          </span>
          <span style={{ color: 'var(--fg-3)' }}>Organisation</span>
          <span>{me.organization?.name ?? me.organization?.id}</span>
          <span style={{ color: 'var(--fg-3)' }}>Role</span>
          <span>{roleLabel(me.role)}</span>
          <span style={{ color: 'var(--fg-3)' }}>Permissions</span>
          <span style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
            {me.permissions.map((p) => (
              <Tag key={p} tone="muted">
                {p}
              </Tag>
            ))}
          </span>
        </div>
      </Panel>

      {isUser && <ChangePasswordPanel />}
      {canKeys && <OwnKeysPanel />}
    </div>
  );
};

function ChangePasswordPanel() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setDone(false);
    if (next !== repeat) {
      setError('The new passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await changePassword(current, next);
      setCurrent('');
      setNext('');
      setRepeat('');
      setDone(true);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const ready = !!current && !!next && !!repeat && !busy;
  return (
    <Panel
      title="Change password"
      subtitle="At least 12 characters. Your other sign-ins are ended."
    >
      <form
        onSubmit={submit}
        style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}
      >
        <Labeled label="Current password">
          <input
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            style={{ ...fieldStyle, width: 200 }}
          />
        </Labeled>
        <Labeled label="New password">
          <input
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            style={{ ...fieldStyle, width: 200 }}
          />
        </Labeled>
        <Labeled label="Repeat new password">
          <input
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
            style={{ ...fieldStyle, width: 200 }}
          />
        </Labeled>
        <Btn variant="primary" size="md" disabled={!ready}>
          {busy ? 'Saving…' : 'Change password'}
        </Btn>
      </form>
      {error && <div style={{ ...errorLine, marginTop: 10 }}>{error}</div>}
      {done && (
        <div style={{ marginTop: 10, fontSize: 12, color: 'var(--pass)' }}>
          Password changed. Other browsers signed in as you were signed out.
        </div>
      )}
    </Panel>
  );
}

function OwnKeysPanel() {
  const { me } = useMe();
  const { data, error, refetch, loading } = useResource(fetchApiKeys, { pollMs: 0 });
  const [created, setCreated] = useState<CreatedKey | null>(null);
  // An admin's list holds every key of the organisation: keep only this caller's.
  const mine = data.filter((k) => k.owner.type === me.actor.type && k.owner.id === me.actor.id);

  return (
    <Panel
      title="Your API keys"
      subtitle={loading ? 'Loading…' : 'For scripts and CI; a key never holds more than you do'}
      noPad
    >
      <div style={{ padding: 16, borderBottom: '1px solid var(--line-1)' }}>
        {created && (
          <RevealOnce
            title={`New key "${created.record.name}"`}
            value={created.key}
            note={NEW_KEY_NOTE}
            onDone={() => setCreated(null)}
          />
        )}
        <CreateKeyForm
          permissions={me.permissions}
          onCreated={(c) => {
            setCreated(c);
            refetch();
          }}
        />
      </div>
      {error ? <LoadError error={error} /> : <KeyTable keys={mine} onRevoked={refetch} />}
    </Panel>
  );
}
