// Account: who you are, change password, and your own API keys.
// The key/link widgets here are shared with the Organisation screen.

import { useState } from 'react';
import type { CSSProperties, FormEvent, ReactNode } from 'react';
import {
  Btn,
  Field,
  FieldError,
  IconAlert,
  IconCopy,
  IconPlus,
  LoadError,
  Panel,
  Status,
  controlStyle,
} from '../primitives';
import type { StateTone } from '../primitives';
import {
  changePassword,
  createApiKey,
  fetchApiKeys,
  fetchOAuthGrants,
  fetchTeams,
  getApiKey,
  revokeApiKey,
  revokeOAuthGrant,
  type OAuthGrant,
  setApiKey,
  useResource,
  type ApiError,
  type ApiKeyRecord,
  type CreatedKey,
} from '../api';
import { useMe } from '../LoginGate';
import { initialsOf, roleLabel } from '../shell';
import { TwoStepPanel } from './TwoStepPanel';

// ───────── Shared bits ─────────
/** Form control style (36px), shared with the Organisation screen. */
export const fieldStyle: CSSProperties = controlStyle;

/** A select inside a table row: 32px so rows stay compact. */
export const compactFieldStyle: CSSProperties = { ...controlStyle, height: 32, padding: '0 8px' };

export const fmtDate = (v: string | null | undefined): string =>
  v ? new Date(v).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';

export const errText = (err: unknown): string => (err as ApiError)?.message ?? String(err);

export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return <Field label={label}>{children}</Field>;
}

/** The page wrapper for Account and Organisation: one canvas, sections 24px apart. */
export function Page({
  title,
  subtitle,
  right,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Controls at the right of the title, such as a period and an export. */
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div style={{ flex: 1, overflow: 'auto' }}>
      <div
        style={{
          maxWidth: 1280,
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 16, flexWrap: 'wrap' }}>
          <h1
            style={{
              margin: 0,
              flex: '1 1 240px',
              minWidth: 0,
              fontSize: 24,
              lineHeight: '32px',
              fontWeight: 600,
              letterSpacing: '-0.96px',
              color: 'var(--text-primary)',
            }}
          >
            {title}
            {subtitle && (
              <span
                style={{
                  display: 'block',
                  marginTop: 4,
                  fontSize: 14,
                  lineHeight: '20px',
                  fontWeight: 400,
                  letterSpacing: 0,
                  color: 'var(--text-secondary)',
                }}
              >
                {subtitle}
              </span>
            )}
          </h1>
          {right}
        </div>
        {children}
      </div>
    </div>
  );
}

/** Panels on these pages keep their natural height inside the scrolling page. */
export const sectionStyle: CSSProperties = { flex: 'none' };

/** The form area at the top of a panel, above its table. */
export const formArea: CSSProperties = {
  padding: 16,
  borderBottom: '1px solid var(--line)',
  display: 'flex',
  flexDirection: 'column',
  gap: 16,
};

/** Copies `text`; falls back to selecting it when the clipboard API is unavailable (plain HTTP). */
export function CopyButton({ text, targetId }: { text: string; targetId: string }) {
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
    <Btn
      type="button"
      variant="secondary"
      size="lg"
      icon={<IconCopy size={16} />}
      onClick={() => void copy()}
    >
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
        padding: 16,
        background: 'var(--surface-inset)',
        borderRadius: 6,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }}
    >
      <div style={{ fontSize: 14, color: 'var(--text-primary)', fontWeight: 500 }}>{title}</div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <code
          id={id}
          style={{
            flex: 1,
            minHeight: 36,
            display: 'flex',
            alignItems: 'center',
            padding: '6px 12px',
            background: 'var(--surface-raised)',
            border: '1px solid var(--line)',
            borderRadius: 6,
            color: 'var(--text-primary)',
            fontSize: 13,
            fontFamily: 'var(--font-mono)',
            wordBreak: 'break-all',
            userSelect: 'all',
          }}
        >
          {value}
        </code>
        <CopyButton text={value} targetId={id} />
        <Btn type="button" variant="primary" size="lg" onClick={onDone}>
          Done
        </Btn>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 8,
          fontSize: 14,
          color: 'var(--text-secondary)',
        }}
      >
        <IconAlert size={16} style={{ color: 'var(--state-warn-text)', marginTop: 2 }} />
        <span>{note}</span>
      </div>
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

const checkLabel: CSSProperties = {
  display: 'inline-flex',
  gap: 8,
  alignItems: 'center',
  fontSize: 14,
  color: 'var(--text-secondary)',
};
const checkbox: CSSProperties = { accentColor: 'var(--text-primary)', width: 16, height: 16 };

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
  const [team, setTeam] = useState('');
  const { me } = useMe();
  const allTeams = useResource(fetchTeams, { pollMs: 0 });
  // Only teams the key's owner is in: the Hub refuses any other.
  const ownerId = serviceAccountId ?? me.actor.id;
  const teams = { data: allTeams.data.filter((t) => t.members.some((m) => m.id === ownerId)) };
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
        ...(team ? { teamId: team } : {}),
      });
      setName('');
      setTeam('');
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
    <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <Field label="Key name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. CI pipeline"
            style={{ ...fieldStyle, width: 240 }}
          />
        </Field>
        <Field label="Expires">
          <select value={days} onChange={(e) => setDays(e.target.value)} style={fieldStyle}>
            {EXPIRY_OPTIONS.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        {teams.data.length > 0 && (
          <Field label="Team">
            <select value={team} onChange={(e) => setTeam(e.target.value)} style={fieldStyle}>
              <option value="">Every team of the owner</option>
              {teams.data.map((t) => (
                <option key={t.id} value={t.id}>
                  Only {t.name}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Btn
          variant="primary"
          size="lg"
          icon={<IconPlus size={16} />}
          disabled={busy || !name.trim()}
        >
          {busy ? 'Creating…' : 'Create key'}
        </Btn>
      </div>
      <fieldset
        style={{
          border: 0,
          margin: 0,
          padding: 0,
          display: 'flex',
          gap: '8px 16px',
          flexWrap: 'wrap',
        }}
      >
        <legend className="sr-only">Permissions</legend>
        <label style={checkLabel}>
          <input
            type="checkbox"
            checked={allScopes}
            onChange={(e) => setAllScopes(e.target.checked)}
            style={checkbox}
          />
          All of the owner&rsquo;s permissions
        </label>
        {!allScopes &&
          permissions.map((perm) => (
            <label key={perm} style={checkLabel}>
              <input
                type="checkbox"
                checked={scopes.has(perm)}
                onChange={() => toggle(perm)}
                style={checkbox}
              />
              <code style={{ fontFamily: 'var(--font-mono)', fontSize: 13 }}>{perm}</code>
            </label>
          ))}
      </fieldset>
      {error && <FieldError>{error}</FieldError>}
    </form>
  );
}

const keyStatus = (k: ApiKeyRecord): { label: string; tone: StateTone; active: boolean } => {
  if (k.revokedAt) return { label: 'Revoked', tone: 'off', active: false };
  if (k.expiresAt && new Date(k.expiresAt).getTime() <= Date.now()) {
    return { label: 'Expired', tone: 'off', active: false };
  }
  return { label: 'Active', tone: 'ok', active: true };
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
    return (
      <div style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>No API keys yet.</div>
    );
  }
  return (
    <>
      {error && (
        <div style={{ padding: '12px 12px 0' }}>
          <FieldError>{error}</FieldError>
        </div>
      )}
      <table className="ds-table">
        <thead>
          <tr>
            <th scope="col">Name</th>
            {ownerName && <th scope="col">Owner</th>}
            <th scope="col">Key</th>
            <th scope="col">Scopes</th>
            <th scope="col">Last used</th>
            <th scope="col">Expires</th>
            <th scope="col">Status</th>
            <th scope="col" style={{ width: 96 }}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => {
            const st = keyStatus(k);
            return (
              <tr key={k.id}>
                <td className="primary" style={{ whiteSpace: 'nowrap' }}>
                  {k.name}
                </td>
                {ownerName && <td>{ownerName(k)}</td>}
                <td className="mono" style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
                  xk_{k.prefix}_…
                </td>
                <td className="mono" style={{ fontSize: 13 }}>
                  {k.scopes === 'all' ? 'all' : k.scopes.join(', ')}
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(k.lastUsedAt)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {k.expiresAt ? fmtDate(k.expiresAt) : 'Never'}
                </td>
                <td>
                  <Status tone={st.tone}>{st.label}</Status>
                </td>
                <td className="actions">
                  {st.active && (
                    <Btn
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={busy === k.id}
                      onClick={() => void revoke(k)}
                    >
                      {busy === k.id ? 'Revoking…' : 'Revoke'}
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

  const who = me.email ?? (me.actor.type === 'bootstrap' ? 'Bootstrap administrator' : me.actor.id);

  return (
    <Page title="Account" subtitle="Your profile, password, two-step sign-in and API keys">
      <Panel title="Profile" subtitle="Who this browser is signed in as" style={sectionStyle} noPad>
        <div className="flex items-center gap-4 px-5 py-5">
          <span
            aria-hidden="true"
            className="grid h-12 w-12 flex-none place-items-center rounded-full text-[15px] font-semibold"
            style={{ background: 'var(--text-primary)', color: 'var(--on-primary)' }}
          >
            {initialsOf(who)}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-base font-semibold text-ink">{who}</div>
            <div className="text-[13px] text-text-muted">
              {roleLabel(me.role)} · {me.organization?.name ?? me.organization?.id} · signed in with{' '}
              {mode === 'cookie'
                ? 'a password'
                : mode === 'key'
                  ? 'an API key'
                  : 'no credential (open dev mode)'}
            </div>
          </div>
        </div>
        <details className="border-t border-line">
          <summary className="flex cursor-pointer list-none items-center justify-between px-5 py-3 text-[13px] font-medium text-text-secondary hover:bg-canvas">
            Permissions
            <span className="text-xs font-normal text-text-muted">
              {me.permissions.length} granted
            </span>
          </summary>
          <div className="flex flex-wrap gap-1.5 px-5 pb-4">
            {me.permissions.map((p) => (
              <code
                key={p}
                className="mono rounded px-1.5 text-xs text-text-secondary"
                style={{
                  boxShadow: 'inset 0 0 0 1px var(--line-control)',
                  background: 'var(--surface-canvas)',
                }}
              >
                {p}
              </code>
            ))}
          </div>
        </details>
      </Panel>

      {mode === 'key' && <ThisBrowserPanel />}
      {isUser && <ChangePasswordPanel />}
      {isUser && mode === 'cookie' && <TwoStepPanel />}
      {canKeys && <OwnKeysPanel />}
      {isUser && <AgentSignInsPanel />}
    </Page>
  );
};

/**
 * The AI agents this person let act as them through OAuth on /xenon/mcp (ADR-0045), in this
 * organisation, and signing one out: its tokens stop at once and the phones it leased are freed.
 */
function AgentSignInsPanel() {
  const { data, error, refetch, loading } = useResource(fetchOAuthGrants, { pollMs: 0 });
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const signOutAgent = async (g: OAuthGrant) => {
    if (
      !window.confirm(
        `Sign out "${g.clientName}"? It stops working at once, and the devices it leased are freed.`,
      )
    ) {
      return;
    }
    setBusy(g.id);
    setFailure(null);
    try {
      await revokeOAuthGrant(g.id);
      refetch();
    } catch (err) {
      setFailure(errText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Panel
      title="Agent sign-ins"
      subtitle={
        loading
          ? 'Loading…'
          : 'AI agents you let use this lab as you, through MCP; never more than your role'
      }
      style={sectionStyle}
      noPad
    >
      {failure && (
        <div style={{ padding: '12px 12px 0' }}>
          <FieldError>{failure}</FieldError>
        </div>
      )}
      {error ? (
        <LoadError error={error} />
      ) : data.length === 0 ? (
        <div style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>
          No agent is signed in as you here.
        </div>
      ) : (
        <table className="ds-table">
          <thead>
            <tr>
              <th scope="col">Agent</th>
              <th scope="col">Can</th>
              <th scope="col">Signed in</th>
              <th scope="col">Last refreshed</th>
              <th scope="col">Ends</th>
              <th scope="col" style={{ width: 112 }}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.map((g) => (
              <tr key={g.id}>
                <td className="primary">{g.clientName}</td>
                <td className="mono" style={{ fontSize: 13 }}>
                  {g.scopes.join(', ')}
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(g.createdAt)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(g.lastUsedAt)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(g.expiresAt)}</td>
                <td className="actions">
                  <Btn
                    type="button"
                    variant="danger"
                    size="sm"
                    disabled={busy === g.id}
                    onClick={() => void signOutAgent(g)}
                  >
                    {busy === g.id ? 'Signing out…' : 'Sign out'}
                  </Btn>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

/** The key this browser holds, for key sign-in only: a cookie session keeps no secret here. */
function ThisBrowserPanel() {
  const [showKey, setShowKey] = useState(false);
  const key = getApiKey() ?? '';
  const masked = key ? '•'.repeat(Math.min(32, key.length)) : '(no key stored)';
  const rotate = () => {
    const next = window.prompt('Paste the new Xenon API key:');
    if (!next) return;
    setApiKey(next.trim());
    window.location.reload();
  };
  const logout = () => {
    setApiKey(null);
    window.location.reload();
  };
  return (
    <Panel
      title="This browser"
      subtitle="The key it uses for /xenon/api requests and the live connection"
      style={sectionStyle}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <code
            className="mono"
            style={{
              flex: 1,
              minWidth: 0,
              height: 32,
              lineHeight: '30px',
              padding: '0 12px',
              background: 'var(--surface-inset)',
              border: '1px solid var(--line)',
              borderRadius: 6,
              color: 'var(--text-primary)',
              fontSize: 13,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {showKey ? key || '(no key stored)' : masked}
          </code>
          <Btn variant="outline" size="sm" onClick={() => setShowKey((v) => !v)}>
            {showKey ? 'Hide' : 'Reveal'}
          </Btn>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <Btn variant="outline" size="sm" onClick={rotate}>
            Rotate
          </Btn>
          <Btn variant="outline" size="sm" onClick={logout}>
            Forget this key
          </Btn>
        </div>
        <div style={{ fontSize: 12, lineHeight: '16px', color: 'var(--text-muted)' }}>
          Kept in this browser’s local storage under <code className="mono">xenon.apiKey</code>. The
          Hub answers <code className="mono">401</code> when it does not match its{' '}
          <code className="mono">XENON_API_KEY</code>.
        </div>
      </div>
    </Panel>
  );
}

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
      style={sectionStyle}
    >
      <form
        onSubmit={submit}
        style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}
      >
        <Field label="Current password">
          <input
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            style={{ ...fieldStyle, width: 220 }}
          />
        </Field>
        <Field label="New password">
          <input
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            style={{ ...fieldStyle, width: 220 }}
          />
        </Field>
        <Field label="Repeat new password">
          <input
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(e) => setRepeat(e.target.value)}
            style={{ ...fieldStyle, width: 220 }}
          />
        </Field>
        <Btn variant="primary" size="lg" disabled={!ready}>
          {busy ? 'Saving…' : 'Change password'}
        </Btn>
      </form>
      {error && <FieldError style={{ marginTop: 12 }}>{error}</FieldError>}
      {done && (
        <div role="status" style={{ marginTop: 12 }}>
          <Status tone="ok">
            Password changed. Other browsers signed in as you were signed out.
          </Status>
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
      style={sectionStyle}
      noPad
    >
      <div style={formArea}>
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
