// Device pools (ADR-0020): a pool's devices are granted, by session or reservation, only to its
// members (people, service accounts, teams); there is no admin bypass. A device is in at most one
// pool. Viewing needs `devices:read`, changing `devices:maintain`.

import { useState } from 'react';
import type { FormEvent } from 'react';
import { Btn, FieldError, IconPlus, LoadError, Panel } from '../primitives';
import {
  createPool,
  deletePool,
  fetchFarmDevices,
  fetchMembers,
  fetchPools,
  fetchServiceAccounts,
  fetchTeams,
  updatePool,
  useResource,
  type Pool,
  type PoolError,
} from '../api';
import { useMe } from '../LoginGate';
import { poolBody, poolErrorText, type PoolMember } from '../poolModel';
import { compactFieldStyle, fieldStyle, formArea, Labeled, sectionStyle } from './Account';

interface Draft {
  id: string | null;
  name: string;
  description: string;
  devices: string[];
  members: PoolMember[];
}

const emptyDraft = (): Draft => ({ id: null, name: '', description: '', devices: [], members: [] });

const memberKey = (m: { type: string; id: string }) => `${m.type}:${m.id}`;

export function PoolsPanel({ q, onChanged }: { q: string; onChanged?: () => void }) {
  const { can } = useMe();
  const editable = can('devices:maintain');
  const people = can('members:manage');
  const pools = useResource(fetchPools, { pollMs: 0 });
  const devices = useResource(fetchFarmDevices, { pollMs: 0 });
  const members = useResource(fetchMembers, { pollMs: 0, enabled: people });
  const accounts = useResource(fetchServiceAccounts, { pollMs: 0, enabled: people });
  const teams = useResource(fetchTeams, { pollMs: 0, enabled: people });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const choices: { key: string; ref: PoolMember; label: string }[] = [
    ...teams.data.map((t) => ({
      key: `team:${t.id}`,
      ref: { type: 'team' as const, id: t.id },
      label: `${t.name} (team)`,
    })),
    ...members.data.map((p) => ({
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
  const memberName = (m: { type: string; id: string }) =>
    choices.find((c) => c.key === memberKey(m))?.label ??
    (m.type === 'bootstrap' ? 'Bootstrap key' : `${m.type.replace('_', ' ')} ${m.id.slice(0, 8)}`);
  const deviceName = (udid: string) => devices.data.find((d) => d.udid === udid)?.name ?? udid;
  const poolOf = (udid: string) => pools.data.find((p) => p.devices.includes(udid));

  const startEdit = (p: Pool) => {
    setErr(null);
    setDraft({
      id: p.id,
      name: p.name,
      description: p.description ?? '',
      devices: [...p.devices],
      members: p.members.filter((m): m is PoolMember => m.type !== 'bootstrap'),
    });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    const built = poolBody(draft);
    if ('error' in built) {
      setErr(built.error);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      if (draft.id) {
        await updatePool(draft.id, { ...built.body, description: built.body.description ?? '' });
      } else {
        await createPool(built.body);
      }
      setDraft(null);
      pools.refetch();
      onChanged?.();
    } catch (e2) {
      const pe = e2 as PoolError;
      setErr(pe.body ? poolErrorText(pe.body) : pe.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (p: Pool) => {
    if (!window.confirm(`Delete pool ${p.name}? Its devices become free for everyone.`)) return;
    setBusy(true);
    setErr(null);
    try {
      await deletePool(p.id);
      pools.refetch();
      onChanged?.();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toggleDevice = (udid: string) =>
    setDraft((d) =>
      d
        ? {
            ...d,
            devices: d.devices.includes(udid)
              ? d.devices.filter((x) => x !== udid)
              : [...d.devices, udid],
          }
        : d,
    );
  const [adding, setAdding] = useState('');
  const addMember = () => {
    const pick = choices.find((c) => c.key === adding);
    if (!pick || !draft) return;
    setDraft({ ...draft, members: [...draft.members, pick.ref] });
    setAdding('');
  };

  const shown = pools.data.filter((p) =>
    q
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .every((w) => `${p.name} ${p.description ?? ''}`.toLowerCase().includes(w)),
  );

  return (
    <Panel
      title="Pools"
      subtitle={
        pools.loading
          ? 'Loading…'
          : "A pool's devices go only to its members, by session or reservation; a device is in one pool at most"
      }
      right={
        editable &&
        !draft && (
          <Btn
            type="button"
            variant="primary"
            size="md"
            icon={<IconPlus size={16} />}
            onClick={() => {
              setErr(null);
              setDraft(emptyDraft());
            }}
          >
            New pool
          </Btn>
        )
      }
      style={sectionStyle}
      noPad
    >
      {draft && (
        <form onSubmit={save} style={formArea} aria-label={draft.id ? 'Edit pool' : 'New pool'}>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <Labeled label="Name">
              <input
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="e.g. payments-phones"
                style={{ ...fieldStyle, width: 240 }}
              />
            </Labeled>
            <Labeled label="Description">
              <input
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                placeholder="Optional"
                style={{ ...fieldStyle, width: 320 }}
              />
            </Labeled>
          </div>
          <fieldset className="m-0 border-0 p-0">
            <legend className="mb-1.5 text-sm font-medium text-ink">Devices</legend>
            {devices.data.length === 0 ? (
              <span className="text-xs text-text-muted">No devices yet.</span>
            ) : (
              <div className="flex flex-col gap-1">
                {devices.data.map((d) => {
                  const other = poolOf(d.udid);
                  const elsewhere = other && other.id !== draft.id;
                  return (
                    <label key={d.id} className="flex items-center gap-2 text-sm text-ink">
                      <input
                        type="checkbox"
                        checked={draft.devices.includes(d.udid)}
                        disabled={!!elsewhere}
                        onChange={() => toggleDevice(d.udid)}
                      />
                      <span>{d.name}</span>
                      <span className="text-xs text-text-muted">{d.platform}</span>
                      {elsewhere && (
                        <span className="text-xs text-text-muted">in pool {other.name}</span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </fieldset>
          <fieldset className="m-0 border-0 p-0">
            <legend className="mb-1.5 text-sm font-medium text-ink">Who may use them</legend>
            {draft.members.length === 0 ? (
              <p className="m-0 mb-2 text-xs text-text-muted">
                No members yet: nobody can use these devices until someone is added.
              </p>
            ) : (
              <ul className="m-0 mb-2 flex list-none flex-col gap-1 p-0">
                {draft.members.map((m) => (
                  <li key={memberKey(m)} className="flex items-center gap-2 text-sm">
                    <span>{memberName(m)}</span>
                    <Btn
                      type="button"
                      variant="ghost"
                      size="sm"
                      title={`Remove ${memberName(m)}`}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          members: draft.members.filter((x) => memberKey(x) !== memberKey(m)),
                        })
                      }
                    >
                      Remove
                    </Btn>
                  </li>
                ))}
              </ul>
            )}
            {people ? (
              <span className="inline-flex items-center gap-2">
                <select
                  aria-label="Add a member"
                  value={adding}
                  onChange={(e) => setAdding(e.target.value)}
                  style={{ ...compactFieldStyle, maxWidth: 280 }}
                >
                  <option value="">Add a team, person or service account…</option>
                  {choices
                    .filter((c) => !draft.members.some((m) => memberKey(m) === c.key))
                    .map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.label}
                      </option>
                    ))}
                </select>
                <Btn
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={!adding}
                  onClick={addMember}
                >
                  Add
                </Btn>
              </span>
            ) : (
              <p className="m-0 text-xs text-text-muted">
                Choosing members needs permission to manage members.
              </p>
            )}
          </fieldset>
          {err && <FieldError>{err}</FieldError>}
          <div style={{ display: 'flex', gap: 8 }}>
            <Btn variant="primary" size="md" disabled={busy}>
              {busy ? 'Saving…' : draft.id ? 'Save pool' : 'Create pool'}
            </Btn>
            <Btn type="button" variant="secondary" size="md" onClick={() => setDraft(null)}>
              Cancel
            </Btn>
          </div>
        </form>
      )}
      {!draft && err && (
        <div style={{ padding: '12px 16px' }}>
          <FieldError>{err}</FieldError>
        </div>
      )}
      {pools.error ? (
        <LoadError error={pools.error} />
      ) : shown.length === 0 ? (
        <div style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>
          {pools.data.length === 0
            ? 'No pools yet: every device is open to everyone who may use devices.'
            : 'No pool matches.'}
        </div>
      ) : (
        <table className="ds-table">
          <thead>
            <tr>
              <th scope="col">Pool</th>
              <th scope="col">Devices</th>
              <th scope="col">Who may use them</th>
              {editable && (
                <th scope="col" style={{ width: 180 }}>
                  <span className="sr-only">Actions</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {shown.map((p) => (
              <tr key={p.id}>
                <td className="primary">
                  <div>{p.name}</div>
                  {p.description && (
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{p.description}</div>
                  )}
                </td>
                <td>
                  {p.devices.length === 0 ? (
                    <span style={{ color: 'var(--text-muted)' }}>None</span>
                  ) : (
                    p.devices.map(deviceName).join(', ')
                  )}
                </td>
                <td>
                  {p.members.length === 0 ? (
                    <span style={{ color: 'var(--text-muted)' }}>Nobody</span>
                  ) : (
                    p.members.map(memberName).join(', ')
                  )}
                </td>
                {editable && (
                  <td className="actions">
                    <span style={{ display: 'inline-flex', gap: 8 }}>
                      <Btn
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy || !!draft}
                        onClick={() => startEdit(p)}
                      >
                        Edit
                      </Btn>
                      <Btn
                        type="button"
                        variant="danger"
                        size="sm"
                        disabled={busy}
                        onClick={() => void remove(p)}
                      >
                        Delete
                      </Btn>
                    </span>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
