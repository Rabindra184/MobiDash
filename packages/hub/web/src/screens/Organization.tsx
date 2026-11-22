// Organisation (org admins): members with invite and reset links, service accounts, all keys.
// Panels show only when the caller holds the permission; the Hub enforces it regardless.

import { useState } from 'react';
import type { FormEvent } from 'react';
import { Btn, EmptyState, IconAlert, IconPlus, LoadError, Panel, Tag } from '../primitives';
import {
  changeMemberRole,
  createServiceAccount,
  fetchApiKeys,
  fetchMembers,
  fetchServiceAccounts,
  inviteMember,
  memberResetLink,
  removeMember,
  updateServiceAccount,
  useResource,
  type ApiKeyRecord,
  type CreatedKey,
  type Member,
  type OneTimeLink,
  type ServiceAccount,
} from '../api';
import { useMe } from '../LoginGate';
import { roleLabel } from '../shell';
import {
  CreateKeyForm,
  KeyTable,
  Labeled,
  NEW_KEY_NOTE,
  RevealOnce,
  cell,
  errText,
  errorLine,
  fieldStyle,
  fmtDate,
  headCell,
} from './Account';

/** Membership roles; platform admin is a user flag, never handed out here. */
const ROLES = ['org_admin', 'engineer', 'viewer'] as const;

function RoleSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (role: string) => void;
  disabled?: boolean;
}) {
  return (
    <select
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      style={fieldStyle}
    >
      {ROLES.map((r) => (
        <option key={r} value={r}>
          {roleLabel(r)}
        </option>
      ))}
    </select>
  );
}

const linkNote = (l: OneTimeLink, what: string) =>
  `Send this ${what} link to the person yourself; it works once and expires ${fmtDate(l.expiresAt)}. It is not shown again.`;

export const OrganizationScreen = () => {
  const { me, can } = useMe();
  const members = can('members:manage');
  const allKeys = can('keys:manage');

  if (!members && !allKeys) {
    return (
      <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}>
        <EmptyState
          icon={IconAlert}
          title="Needs an organisation administrator"
          note="Members, service accounts and the organisation's keys are managed by its administrators."
        />
      </div>
    );
  }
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
      <div style={{ fontSize: 12, color: 'var(--fg-2)' }}>
        Organisation <b style={{ color: 'var(--fg-0)' }}>{me.organization?.name}</b>
      </div>
      {members && <MembersPanel selfId={me.actor.id} />}
      {members && <ServiceAccountsPanel canKeys={allKeys} />}
      {allKeys && <AllKeysPanel />}
    </div>
  );
};

// ───────── Members ─────────
function MembersPanel({ selfId }: { selfId: string }) {
  const { data, error, refetch, loading } = useResource(fetchMembers, { pollMs: 0 });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<string>('engineer');
  const [link, setLink] = useState<{ title: string; link: OneTimeLink; what: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    setActionErr(null);
    try {
      await fn();
    } catch (err) {
      setActionErr(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const invite = (e: FormEvent) => {
    e.preventDefault();
    const to = email.trim();
    if (!to) return;
    void run('invite', async () => {
      const l = await inviteMember(to, role);
      setLink({ title: `Invitation for ${to}`, link: l, what: 'invitation' });
      setEmail('');
    });
  };

  const resetLink = (m: Member) =>
    run(m.id, async () => {
      const l = await memberResetLink(m.id);
      setLink({ title: `Password reset link for ${m.email}`, link: l, what: 'reset' });
    });

  const changeRole = (m: Member, next: string) =>
    run(m.id, async () => {
      await changeMemberRole(m.id, next);
      refetch();
    });

  const remove = (m: Member) => {
    if (!window.confirm(`Remove ${m.email} from this organisation?`)) return;
    void run(m.id, async () => {
      await removeMember(m.id);
      refetch();
    });
  };

  return (
    <Panel title="Members" subtitle={loading ? 'Loading…' : `${data.length} people`} noPad>
      <div style={{ padding: 16, borderBottom: '1px solid var(--line-1)' }}>
        {link && (
          <RevealOnce
            title={link.title}
            value={link.link.url}
            note={linkNote(link.link, link.what)}
            onDone={() => setLink(null)}
          />
        )}
        <form onSubmit={invite} style={{ display: 'flex', gap: 10, alignItems: 'flex-end' }}>
          <Labeled label="Invite by email">
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              style={{ ...fieldStyle, width: 260 }}
            />
          </Labeled>
          <Labeled label="Role">
            <RoleSelect value={role} onChange={setRole} />
          </Labeled>
          <Btn
            variant="primary"
            size="md"
            icon={<IconPlus size={12} />}
            disabled={busy === 'invite' || !email.trim()}
          >
            {busy === 'invite' ? 'Inviting…' : 'Create invite link'}
          </Btn>
        </form>
        {actionErr && <div style={{ ...errorLine, marginTop: 8 }}>{actionErr}</div>}
      </div>
      {error ? (
        <LoadError error={error} />
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={headCell}>Email</th>
              <th style={headCell}>Name</th>
              <th style={headCell}>Role</th>
              <th style={headCell}>Status</th>
              <th style={headCell}>Last sign-in</th>
              <th style={{ ...headCell, width: 200 }} />
            </tr>
          </thead>
          <tbody>
            {data.map((m) => (
              <tr key={m.id}>
                <td style={{ ...cell, color: 'var(--fg-0)' }}>
                  {m.email}
                  {m.id === selfId && (
                    <Tag tone="muted" style={{ marginLeft: 6 }}>
                      you
                    </Tag>
                  )}
                </td>
                <td style={cell}>{m.name ?? '—'}</td>
                <td style={cell}>
                  <RoleSelect
                    value={m.role}
                    disabled={busy === m.id}
                    onChange={(r) => void changeRole(m, r)}
                  />
                </td>
                <td style={cell}>
                  <Tag tone={m.status === 'active' ? 'accent' : 'muted'}>{m.status}</Tag>
                </td>
                <td style={cell}>{fmtDate(m.lastLoginAt)}</td>
                <td style={{ ...cell, textAlign: 'right', whiteSpace: 'nowrap' }}>
                  <Btn
                    variant="outline"
                    size="sm"
                    disabled={busy === m.id}
                    onClick={() => void resetLink(m)}
                  >
                    Reset link
                  </Btn>{' '}
                  <Btn
                    variant="danger"
                    size="sm"
                    disabled={busy === m.id}
                    onClick={() => remove(m)}
                  >
                    Remove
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

// ───────── Service accounts ─────────
function ServiceAccountsPanel({ canKeys }: { canKeys: boolean }) {
  const { me } = useMe();
  const { data, error, refetch, loading } = useResource(fetchServiceAccounts, { pollMs: 0 });
  const [name, setName] = useState('');
  const [role, setRole] = useState<string>('engineer');
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [keyFor, setKeyFor] = useState<ServiceAccount | null>(null);
  const [created, setCreated] = useState<CreatedKey | null>(null);

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    setActionErr(null);
    try {
      await fn();
    } catch (err) {
      setActionErr(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    void run('create', async () => {
      await createServiceAccount(name.trim(), role);
      setName('');
      refetch();
    });
  };

  const update = (sa: ServiceAccount, change: { role?: string; disabled?: boolean }) =>
    run(sa.id, async () => {
      await updateServiceAccount(sa.id, change);
      refetch();
    });

  return (
    <Panel
      title="Service accounts"
      subtitle={loading ? 'Loading…' : 'Non-human identities for CI; they sign in with API keys'}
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
        {keyFor && (
          <div
            style={{
              marginBottom: 12,
              padding: 12,
              border: '1px solid var(--line-2)',
              borderRadius: 8,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                marginBottom: 8,
                fontSize: 12,
                color: 'var(--fg-0)',
              }}
            >
              <span style={{ flex: 1 }}>New key for {keyFor.name}</span>
              <Btn variant="ghost" size="sm" onClick={() => setKeyFor(null)}>
                Cancel
              </Btn>
            </div>
            <CreateKeyForm
              permissions={me.permissions}
              serviceAccountId={keyFor.id}
              onCreated={(c) => {
                setCreated(c);
                setKeyFor(null);
              }}
            />
          </div>
        )}
        <form onSubmit={create} style={{ display: 'flex', gap: 10, alignItems: 'flex-end' }}>
          <Labeled label="New service account">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. nightly-ci"
              style={{ ...fieldStyle, width: 260 }}
            />
          </Labeled>
          <Labeled label="Role">
            <RoleSelect value={role} onChange={setRole} />
          </Labeled>
          <Btn
            variant="primary"
            size="md"
            icon={<IconPlus size={12} />}
            disabled={busy === 'create' || !name.trim()}
          >
            Create
          </Btn>
        </form>
        {actionErr && <div style={{ ...errorLine, marginTop: 8 }}>{actionErr}</div>}
      </div>
      {error ? (
        <LoadError error={error} />
      ) : data.length === 0 ? (
        <div style={{ padding: 16, fontSize: 12, color: 'var(--fg-3)' }}>No service accounts.</div>
      ) : (
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th style={headCell}>Name</th>
              <th style={headCell}>Role</th>
              <th style={headCell}>Status</th>
              <th style={headCell}>Created</th>
              <th style={{ ...headCell, width: 200 }} />
            </tr>
          </thead>
          <tbody>
            {data.map((sa) => (
              <tr key={sa.id}>
                <td style={{ ...cell, color: 'var(--fg-0)' }}>{sa.name}</td>
                <td style={cell}>
                  <RoleSelect
                    value={sa.role}
                    disabled={busy === sa.id}
                    onChange={(r) => void update(sa, { role: r })}
                  />
                </td>
                <td style={cell}>
                  <Tag tone={sa.disabledAt ? 'muted' : 'accent'}>
                    {sa.disabledAt ? 'disabled' : 'active'}
                  </Tag>
                </td>
                <td style={cell}>{fmtDate(sa.createdAt)}</td>
                <td style={{ ...cell, textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {canKeys && !sa.disabledAt && (
                    <>
                      <Btn variant="outline" size="sm" onClick={() => setKeyFor(sa)}>
                        New key
                      </Btn>{' '}
                    </>
                  )}
                  <Btn
                    variant={sa.disabledAt ? 'outline' : 'danger'}
                    size="sm"
                    disabled={busy === sa.id}
                    onClick={() => void update(sa, { disabled: !sa.disabledAt })}
                  >
                    {sa.disabledAt ? 'Enable' : 'Disable'}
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

// ───────── All keys ─────────
function AllKeysPanel() {
  const { can } = useMe();
  const { data, error, refetch, loading } = useResource(fetchApiKeys, { pollMs: 0 });
  // Owner names come from the member and service-account lists, when the caller may read them.
  const members = useResource(fetchMembers, { pollMs: 0, enabled: can('members:manage') });
  const accounts = useResource(fetchServiceAccounts, {
    pollMs: 0,
    enabled: can('members:manage'),
  });

  const ownerName = (k: ApiKeyRecord) => {
    if (k.owner.type === 'user') {
      return members.data.find((m) => m.id === k.owner.id)?.email ?? `user ${k.owner.id}`;
    }
    const sa = accounts.data.find((a) => a.id === k.owner.id);
    return sa ? `${sa.name} (service)` : `service ${k.owner.id}`;
  };

  return (
    <Panel
      title="All API keys"
      subtitle={loading ? 'Loading…' : `${data.length} keys in this organisation`}
      right={
        <Btn variant="outline" size="sm" onClick={refetch}>
          Refresh
        </Btn>
      }
      noPad
    >
      {error ? (
        <LoadError error={error} />
      ) : (
        <KeyTable keys={data} onRevoked={refetch} ownerName={ownerName} />
      )}
    </Panel>
  );
}
