// Organisation (org admins): members with invite and reset links, service accounts, teams, all
// keys.
// Panels show only when the caller holds the permission; the Hub enforces it regardless.

import { useState } from 'react';
import type { FormEvent } from 'react';
import {
  Btn,
  EmptyState,
  FieldError,
  IconAlert,
  IconPlus,
  IconSearch,
  IconX,
  LoadError,
  Panel,
  Status,
  Switch,
} from '../primitives';
import type { StateTone } from '../primitives';
import { SignInRulesPanel } from './SignInRulesPanel';
import { PoolsPanel } from './PoolsPanel';
import {
  addTeamMember,
  changeMemberRole,
  createServiceAccount,
  createTeam,
  deleteTeam,
  fetchTeams,
  fetchPools,
  removeTeamMember,
  updateTeam,
  fetchApiKeys,
  fetchMembers,
  fetchServiceAccounts,
  inviteMember,
  memberResetLink,
  resetMemberMfa,
  removeMember,
  updateServiceAccount,
  useResource,
  type ApiKeyRecord,
  type CreatedKey,
  type Member,
  type OneTimeLink,
  type ServiceAccount,
  type Team,
  type TeamMemberRef,
} from '../api';
import { useMe } from '../LoginGate';
import { setMemberBreakGlass } from '../adminApi';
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

/** Whether every word of the search is somewhere in the given fields (case-insensitive). */
const matches = (q: string, ...fields: (string | null | undefined)[]): boolean => {
  const hay = fields.join(' ').toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
};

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
      subtitle={`Members, service accounts, teams, pools and API keys of ${me.organization?.name ?? 'this organisation'}`}
    >
      {can('security:manage') && <SignInRulesPanel />}
      <OrganizationTabs members={members} allKeys={allKeys} selfId={me.actor.id} />
    </Page>
  );
};

type OrgTab = 'members' | 'service' | 'teams' | 'pools' | 'keys';

/** One list at a time, with its count; each list keeps its own add form and actions. */
function OrganizationTabs({
  members,
  allKeys,
  selfId,
}: {
  members: boolean;
  allKeys: boolean;
  selfId: string;
}) {
  const people = useResource(fetchMembers, { enabled: members, pollMs: 0 });
  const accounts = useResource(fetchServiceAccounts, { enabled: members, pollMs: 0 });
  const teams = useResource(fetchTeams, { enabled: members, pollMs: 0 });
  const keys = useResource(fetchApiKeys, { enabled: allKeys, pollMs: 0 });
  const { can } = useMe();
  const poolsVisible = can('devices:read');
  const pools = useResource(fetchPools, { enabled: poolsVisible, pollMs: 0 });
  const available: [OrgTab, string, number | null][] = [
    ...(members
      ? ([
          ['members', 'Members', people.loading ? null : people.data.length],
          ['service', 'Service accounts', accounts.loading ? null : accounts.data.length],
          ['teams', 'Teams', teams.loading ? null : teams.data.length],
        ] as [OrgTab, string, number | null][])
      : []),
    ...(poolsVisible
      ? ([['pools', 'Pools', pools.loading ? null : pools.data.length]] as [
          OrgTab,
          string,
          number | null,
        ][])
      : []),
    ...(allKeys
      ? ([['keys', 'API keys', keys.loading ? null : keys.data.length]] as [
          OrgTab,
          string,
          number | null,
        ][])
      : []),
  ];
  const [tab, setTab] = useState<OrgTab>(available[0]?.[0] ?? 'members');
  const [q, setQ] = useState('');
  return (
    <>
      <div
        role="tablist"
        aria-label="Organisation"
        className="flex gap-1 overflow-x-auto border-b border-line"
        style={sectionStyle}
      >
        {available.map(([key, label, n]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => {
              setTab(key);
              setQ('');
            }}
            className={`flex h-11 flex-none items-center gap-2 whitespace-nowrap px-2.5 text-sm font-medium transition-colors duration-150 ${
              tab === key ? 'text-ink' : 'text-text-muted hover:text-ink'
            }`}
            style={{
              borderBottom: `2px solid ${tab === key ? 'var(--text-primary)' : 'transparent'}`,
              marginBottom: -1,
            }}
          >
            {label}
            <span className="tabnum text-xs text-text-muted">{n ?? '–'}</span>
          </button>
        ))}
      </div>
      <label
        className="flex h-8 w-full items-center gap-2 rounded-control border border-line bg-raised px-2.5 text-text-faint focus-within:border-brand sm:w-72"
        style={sectionStyle}
      >
        <IconSearch size={14} />
        <input
          aria-label="Search this list"
          placeholder="Search this list"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-text-placeholder"
          style={{ height: 'auto', padding: 0 }}
        />
      </label>
      {tab === 'members' && members && <MembersPanel selfId={selfId} q={q} />}
      {tab === 'service' && members && <ServiceAccountsPanel canKeys={allKeys} q={q} />}
      {tab === 'teams' && members && <TeamsPanel q={q} />}
      {tab === 'pools' && poolsVisible && <PoolsPanel q={q} onChanged={pools.refetch} />}
      {tab === 'keys' && allKeys && <AllKeysPanel q={q} />}
    </>
  );
}

// ───────── Members ─────────
function MembersPanel({ selfId, q }: { selfId: string; q: string }) {
  const { data, error, refetch, loading } = useResource(fetchMembers, { pollMs: 0 });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<string>('engineer');
  const [link, setLink] = useState<{ title: string; link: OneTimeLink; what: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    setActionErr(null);
    setNotice(null);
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

  // A lost phone (ADR-0052): the member's second factor goes and their browser sign-ins end.
  const resetMfa = (m: Member) => {
    if (
      !window.confirm(
        `Remove ${m.email}'s two-step sign-in? Their browser sign-ins end; they set it up again where it is required.`,
      )
    ) {
      return;
    }
    void run(m.id, async () => {
      const { removed } = await resetMemberMfa(m.id);
      setNotice(
        removed
          ? `Two-step sign-in removed for ${m.email}.`
          : `${m.email} had no two-step sign-in.`,
      );
    });
  };

  const changeRole = (m: Member, next: string) =>
    run(m.id, async () => {
      await changeMemberRole(m.id, next);
      refetch();
    });

  const setBreakGlass = (m: Member, value: boolean) =>
    run(m.id, async () => {
      await setMemberBreakGlass(m.id, value);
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
            <Btn type="button" variant="secondary" size="sm" onClick={() => setLink(null)}>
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
        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)', maxWidth: 720 }}>
          A break-glass member keeps signing in with their password when single sign-on turns local
          passwords off, so an admin can still get in if Microsoft is down. Each such sign-in is
          audited. Keep at least one admin flagged while passwords are off.
        </p>
        {actionErr && <FieldError>{actionErr}</FieldError>}
        {notice && (
          <div role="status">
            <Status tone="ok">{notice}</Status>
          </div>
        )}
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
              <th scope="col">Break-glass</th>
              <th scope="col">Last sign-in</th>
              <th scope="col" style={{ width: 300 }}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data
              .filter((m) => matches(q, m.email, m.name))
              .map((m) => {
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
                    <td>
                      <Switch
                        on={m.breakGlass === true}
                        label={`Break-glass: ${m.email}`}
                        disabled={busy === m.id}
                        onChange={(v) => void setBreakGlass(m, v)}
                      />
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
                          variant="secondary"
                          size="sm"
                          disabled={busy === m.id}
                          onClick={() => resetMfa(m)}
                        >
                          Reset two-step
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
function ServiceAccountsPanel({ canKeys, q }: { canKeys: boolean; q: string }) {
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
                variant="secondary"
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
        <div style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>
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
            {data
              .filter((sa) => matches(q, sa.name))
              .map((sa) => (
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

// ───────── Teams (ADR-0038) ─────────
/**
 * Teams own devices through pools: a pool that lists a team gives its devices to the team's
 * members and hides them from everyone else below org admin. Pools are edited on the Pools tab.
 */
function TeamsPanel({ q }: { q: string }) {
  const teams = useResource(fetchTeams, { pollMs: 0 });
  const people = useResource(fetchMembers, { pollMs: 0 });
  const accounts = useResource(fetchServiceAccounts, { pollMs: 0 });
  const [name, setName] = useState('');
  const [adding, setAdding] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);

  const nameOf = (m: TeamMemberRef): string => {
    if (m.type === 'user') {
      const p = people.data.find((x) => x.id === m.id);
      return p ? (p.name ?? p.email) : 'Unknown person';
    }
    return accounts.data.find((x) => x.id === m.id)?.name ?? 'Unknown service account';
  };
  const everyone: { key: string; ref: TeamMemberRef; label: string }[] = [
    ...people.data.map((p) => ({
      key: `user:${p.id}`,
      ref: { type: 'user' as const, id: p.id },
      label: p.name ? `${p.name} (${p.email})` : p.email,
    })),
    ...accounts.data.map((a) => ({
      key: `service_account:${a.id}`,
      ref: { type: 'service_account' as const, id: a.id },
      label: `${a.name} (service account)`,
    })),
  ];

  const run = async (id: string, fn: () => Promise<void>) => {
    setBusy(id);
    setActionErr(null);
    try {
      await fn();
      teams.refetch();
    } catch (err) {
      setActionErr(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    void run('create', async () => {
      await createTeam({ name: n });
      setName('');
    });
  };

  const add = (t: Team) => {
    const pick = everyone.find((x) => x.key === adding[t.id]);
    if (!pick) return;
    void run(t.id, async () => {
      await addTeamMember(t.id, pick.ref);
      setAdding((a) => ({ ...a, [t.id]: '' }));
    });
  };

  const remove = (t: Team, m: TeamMemberRef) =>
    void run(t.id, () => removeTeamMember(t.id, m).then(() => undefined));

  const drop = (t: Team) => {
    if (!window.confirm(`Delete team ${t.name}?`)) return;
    void run(t.id, () => deleteTeam(t.id));
  };

  // The device limit field's draft per team; untouched, it shows the saved limit (ADR-0046).
  const [limits, setLimits] = useState<Record<string, string>>({});
  const limitDraft = (t: Team) =>
    limits[t.id] ?? (t.maxDevices === null ? '' : String(t.maxDevices));
  const saveLimit = (e: FormEvent, t: Team) => {
    e.preventDefault();
    const text = limitDraft(t).trim();
    const value = text === '' ? null : Number(text);
    if (value !== null && (!Number.isInteger(value) || value < 0)) {
      setActionErr('A device limit is a whole number, 0 or more; leave it empty for no limit');
      return;
    }
    void run(t.id, async () => {
      await updateTeam(t.id, { maxDevices: value });
      setLimits(({ [t.id]: _saved, ...rest }) => rest);
    });
  };

  return (
    <Panel
      title="Teams"
      subtitle={
        teams.loading
          ? 'Loading…'
          : 'A pool that lists a team gives its devices to the team and hides them from others'
      }
      style={sectionStyle}
      noPad
    >
      <div style={formArea}>
        <form
          onSubmit={create}
          style={{ display: 'flex', gap: 12, alignItems: 'flex-end', flexWrap: 'wrap' }}
        >
          <Labeled label="New team">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. payments"
              style={{ ...fieldStyle, width: 280 }}
            />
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
      {teams.error ? (
        <LoadError error={teams.error} />
      ) : teams.data.length === 0 ? (
        <div style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>No teams yet.</div>
      ) : (
        <table className="ds-table">
          <thead>
            <tr>
              <th scope="col">Team</th>
              <th scope="col">Members</th>
              <th scope="col">Pools</th>
              <th scope="col">Devices</th>
              <th scope="col" style={{ width: 320 }}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {teams.data
              .filter((t) => matches(q, t.name))
              .map((t) => {
                const outside = everyone.filter(
                  (x) => !t.members.some((m) => m.type === x.ref.type && m.id === x.ref.id),
                );
                return (
                  <tr key={t.id}>
                    <td className="primary">{t.name}</td>
                    <td>
                      {t.members.length === 0 ? (
                        <span style={{ color: 'var(--text-muted)' }}>No members</span>
                      ) : (
                        <ul
                          style={{
                            listStyle: 'none',
                            margin: 0,
                            padding: 0,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 4,
                          }}
                        >
                          {t.members.map((m) => (
                            <li
                              key={`${m.type}:${m.id}`}
                              style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                            >
                              <span>{nameOf(m)}</span>
                              <Btn
                                type="button"
                                variant="ghost"
                                size="sm"
                                icon={<IconX size={14} />}
                                title={`Remove ${nameOf(m)} from ${t.name}`}
                                disabled={busy === t.id}
                                onClick={() => remove(t, m)}
                              />
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td>
                      {t.pools.length ? (
                        <span className="mono">{t.pools.join(', ')}</span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>None</span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <span>
                          {t.maxDevices === null
                            ? `${t.inUse} in use, no limit`
                            : `${t.inUse} of ${t.maxDevices} in use`}
                        </span>
                        {t.maxDevices !== null && t.inUse >= t.maxDevices && (
                          <Status tone="warn" size="sm">
                            Limit reached: new requests wait
                          </Status>
                        )}
                        <form
                          onSubmit={(e) => saveLimit(e, t)}
                          style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}
                        >
                          <input
                            type="number"
                            min={0}
                            step={1}
                            inputMode="numeric"
                            aria-label={`Device limit of ${t.name}`}
                            title="Device limit: most devices the team may hold at once"
                            placeholder="No limit"
                            value={limitDraft(t)}
                            onChange={(e) => setLimits((l) => ({ ...l, [t.id]: e.target.value }))}
                            style={{ ...compactFieldStyle, width: 96 }}
                          />
                          <Btn
                            variant="secondary"
                            size="sm"
                            disabled={busy === t.id || limits[t.id] === undefined}
                          >
                            Set limit
                          </Btn>
                        </form>
                      </div>
                    </td>
                    <td className="actions">
                      <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                        <select
                          aria-label={`Add a member to ${t.name}`}
                          value={adding[t.id] ?? ''}
                          onChange={(e) => setAdding((a) => ({ ...a, [t.id]: e.target.value }))}
                          style={{ ...compactFieldStyle, maxWidth: 180 }}
                        >
                          <option value="">Add member…</option>
                          {outside.map((x) => (
                            <option key={x.key} value={x.key}>
                              {x.label}
                            </option>
                          ))}
                        </select>
                        <Btn
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={busy === t.id || !adding[t.id]}
                          onClick={() => add(t)}
                        >
                          Add
                        </Btn>
                        <Btn
                          type="button"
                          variant="danger"
                          size="sm"
                          disabled={busy === t.id}
                          onClick={() => drop(t)}
                        >
                          Delete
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

// ───────── All keys ─────────
function AllKeysPanel({ q }: { q: string }) {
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
        <KeyTable
          keys={data.filter((k) => matches(q, k.name, k.prefix, ownerName(k)))}
          onRevoked={refetch}
          ownerName={ownerName}
        />
      )}
    </Panel>
  );
}
