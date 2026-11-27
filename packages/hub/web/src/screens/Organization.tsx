// Organisation (org admins): members with invite and reset links, service accounts, all keys.
// Panels show only when the caller holds the permission; the Hub enforces it regardless.

import { useState } from 'react';
import type { FormEvent } from 'react';
import {
  Btn,
  EmptyState,
  FieldError,
  IconAlert,
  IconPlus,
  IconX,
  LoadError,
  Panel,
  Status,
} from '../primitives';
import type { StateTone } from '../primitives';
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
  Page,
  RevealOnce,
  compactFieldStyle,
  errText,
  fieldStyle,
  fmtDate,
  formArea,
  sectionStyle,
} from './Account';

/** Membership roles; platform admin is a user flag, never handed out here. */
const ROLES = ['org_admin', 'engineer', 'viewer'] as const;

/** Account status → state color and word. */
const accountStatus = (status: string): { tone: StateTone; label: string } =>
  status === 'active'
    ? { tone: 'ok', label: 'Active' }
    : status === 'disabled'
      ? { tone: 'off', label: 'Disabled' }
      : { tone: 'warn', label: status.charAt(0).toUpperCase() + status.slice(1) };

function RoleSelect({
  value,
  onChange,
  disabled,
  compact,
  label,
}: {
  value: string;
  onChange: (role: string) => void;
  disabled?: boolean;
  /** 32px, for table rows. */
  compact?: boolean;
  /** Accessible name when there is no visible label (table rows). */
  label?: string;
}) {
  return (
    <select
      value={value}
      disabled={disabled}
      aria-label={label}
      onChange={(e) => onChange(e.target.value)}
      style={compact ? compactFieldStyle : fieldStyle}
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
    <Page
      title="Organisation"
      subtitle={`Members, service accounts and API keys of ${me.organization?.name ?? 'this organisation'}`}
    >
      {members && <MembersPanel selfId={me.actor.id} />}
      {members && <ServiceAccountsPanel canKeys={allKeys} />}
      {allKeys && <AllKeysPanel />}
    </Page>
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
    <Panel
      title="Members"
      subtitle={loading ? 'Loading…' : `${data.length} ${data.length === 1 ? 'person' : 'people'}`}
      style={sectionStyle}
      noPad
    >
      <div style={formArea}>
        {link && link.link.url && (
          <RevealOnce
            title={link.title}
            value={link.link.url}
            note={linkNote(link.link, link.what)}
            onDone={() => setLink(null)}
          />
        )}
        {link && link.link.sent && (
          <div style={{ fontSize: 14, color: 'var(--text-secondary)' }}>
            {link.title}: emailed to {link.link.to}. It works once and expires{' '}
            {fmtDate(link.link.expiresAt)}.{' '}
            <Btn type="button" variant="ghost" size="sm" onClick={() => setLink(null)}>
              Dismiss
            </Btn>
          </div>
        )}
        <form
          onSubmit={invite}
          style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}
        >
          <Labeled label="Invite by email">
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              style={{ ...fieldStyle, width: 280 }}
            />
          </Labeled>
          <Labeled label="Role">
            <RoleSelect value={role} onChange={setRole} />
          </Labeled>
          <Btn
            variant="primary"
            size="lg"
            icon={<IconPlus size={16} />}
            disabled={busy === 'invite' || !email.trim()}
          >
            {busy === 'invite' ? 'Inviting…' : 'Create invite link'}
          </Btn>
        </form>
        {actionErr && <FieldError>{actionErr}</FieldError>}
      </div>
      {error ? (
        <LoadError error={error} />
      ) : (
        <table className="ds-table">
          <thead>
            <tr>
              <th scope="col">Email</th>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col">Status</th>
              <th scope="col">Last sign-in</th>
              <th scope="col" style={{ width: 200 }}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.map((m) => {
              const st = accountStatus(m.status);
              return (
                <tr key={m.id}>
                  <td className="primary" style={{ whiteSpace: 'nowrap' }}>
                    {m.email}
                    {m.id === selfId && (
                      <span style={{ marginLeft: 6, color: 'var(--text-muted)' }}>(you)</span>
                    )}
                  </td>
                  <td>{m.name ?? '—'}</td>
                  <td>
                    <RoleSelect
                      compact
                      label={`Role of ${m.email}`}
                      value={m.role}
                      disabled={busy === m.id}
                      onChange={(r) => void changeRole(m, r)}
                    />
                  </td>
                  <td>
                    <Status tone={st.tone}>{st.label}</Status>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(m.lastLoginAt)}</td>
                  <td className="actions">
                    <span style={{ display: 'inline-flex', gap: 8 }}>
                      <Btn
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy === m.id}
                        onClick={() => void resetLink(m)}
                      >
                        Reset link
                      </Btn>
                      <Btn
                        type="button"
                        variant="danger"
                        size="sm"
                        disabled={busy === m.id}
                        onClick={() => remove(m)}
                      >
                        Remove
                      </Btn>
                    </span>
                  </td>
                </tr>
              );
            })}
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
        {keyFor && (
          <div
            style={{
              padding: 16,
              background: 'var(--surface-inset)',
              borderRadius: 6,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                marginBottom: 12,
                fontSize: 14,
                fontWeight: 500,
                color: 'var(--text-primary)',
              }}
            >
              <span style={{ flex: 1 }}>New key for {keyFor.name}</span>
              <Btn
                type="button"
                variant="ghost"
                size="sm"
                icon={<IconX size={14} />}
                onClick={() => setKeyFor(null)}
              >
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
        <form
          onSubmit={create}
          style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}
        >
          <Labeled label="New service account">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. nightly-ci"
              style={{ ...fieldStyle, width: 280 }}
            />
          </Labeled>
          <Labeled label="Role">
            <RoleSelect value={role} onChange={setRole} />
          </Labeled>
          <Btn
            variant="primary"
            size="lg"
            icon={<IconPlus size={16} />}
            disabled={busy === 'create' || !name.trim()}
          >
            Create
          </Btn>
        </form>
        {actionErr && <FieldError>{actionErr}</FieldError>}
      </div>
      {error ? (
        <LoadError error={error} />
      ) : data.length === 0 ? (
        <div style={{ padding: 20, fontSize: 14, color: 'var(--text-muted)' }}>
          No service accounts yet.
        </div>
      ) : (
        <table className="ds-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Role</th>
              <th scope="col">Status</th>
              <th scope="col">Created</th>
              <th scope="col" style={{ width: 200 }}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.map((sa) => (
              <tr key={sa.id}>
                <td className="primary">{sa.name}</td>
                <td>
                  <RoleSelect
                    compact
                    label={`Role of ${sa.name}`}
                    value={sa.role}
                    disabled={busy === sa.id}
                    onChange={(r) => void update(sa, { role: r })}
                  />
                </td>
                <td>
                  <Status tone={sa.disabledAt ? 'off' : 'ok'}>
                    {sa.disabledAt ? 'Disabled' : 'Active'}
                  </Status>
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(sa.createdAt)}</td>
                <td className="actions">
                  <span style={{ display: 'inline-flex', gap: 8 }}>
                    {canKeys && !sa.disabledAt && (
                      <Btn
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => setKeyFor(sa)}
                      >
                        New key
                      </Btn>
                    )}
                    <Btn
                      type="button"
                      variant={sa.disabledAt ? 'secondary' : 'danger'}
                      size="sm"
                      disabled={busy === sa.id}
                      onClick={() => void update(sa, { disabled: !sa.disabledAt })}
                    >
                      {sa.disabledAt ? 'Enable' : 'Disable'}
                    </Btn>
                  </span>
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
        <Btn type="button" variant="secondary" size="md" onClick={refetch}>
          Refresh
        </Btn>
      }
      style={sectionStyle}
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
