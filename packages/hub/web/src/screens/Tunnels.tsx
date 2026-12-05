// Private-network tunnels (ADR-0025): a tester's `xenon-tunnel` client relays an Android phone's
// traffic to hosts on the tester's own network, and only to the hosts the tunnel allows. A session
// of the tunnel's creator uses it with `xenon:networkTunnel`. The Hub never dials a target itself.

import { useState } from 'react';
import type { FormEvent } from 'react';
import { Btn, FieldError, IconPlus, LoadError, Panel } from '../primitives';
import { closeTunnel, createTunnel, fetchTunnels, useResource } from '../api';
import { useMe } from '../LoginGate';
import { parseHosts, tunnelCommand, tunnelStateLabel, type NetworkTunnel } from '../tunnelModel';
import { relTime } from '../format';
import { fieldStyle, formArea, Labeled, Page, sectionStyle } from './Account';
import { copyWithToast } from '../toast';

export function TunnelsScreen() {
  const { me, can } = useMe();
  const tunnels = useResource(fetchTunnels, { pollMs: 10_000 });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [hosts, setHosts] = useState('');
  const [hours, setHours] = useState('24');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [created, setCreated] = useState<NetworkTunnel | null>(null);
  const hub = window.location.origin;
  const mayCloseAny = can('devices:maintain');

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseHosts(hosts);
    if ('error' in parsed) {
      setErr(parsed.error);
      return;
    }
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0 || h > 168) {
      setErr('A tunnel lasts 1 to 168 hours (7 days).');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const t = await createTunnel({
        name: name.trim() || undefined,
        hosts: parsed.hosts,
        expiresInMinutes: Math.round(h * 60),
      });
      setCreated(t);
      setOpen(false);
      setName('');
      setHosts('');
      tunnels.refetch();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const close = async (t: NetworkTunnel) => {
    if (!window.confirm(`Close tunnel ${t.name}? An attached client is dropped.`)) return;
    try {
      await closeTunnel(t.id);
      tunnels.refetch();
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };

  const mine = (t: NetworkTunnel) => t.createdBy.id === me.actor.id;

  return (
    <Page
      title="Tunnels"
      subtitle="Let an Android phone reach hosts on your own network, through a client you run there"
      right={
        !open && (
          <Btn
            variant="primary"
            size="md"
            icon={<IconPlus size={16} />}
            onClick={() => {
              setErr(null);
              setOpen(true);
            }}
          >
            New tunnel
          </Btn>
        )
      }
    >
      {created && (
        <Panel
          title={`Tunnel ${created.name} is ready`}
          subtitle="Run the client on a machine that can reach these hosts, with your API key in XENON_API_KEY"
          style={sectionStyle}
        >
          <pre className="mono m-0 overflow-x-auto rounded-control bg-inset p-3 text-xs leading-5 text-ink">
            {tunnelCommand(hub, created)}
          </pre>
          <p className="m-0 mt-3 text-sm text-text-secondary">
            Then start an Appium session with{' '}
            <code className="mono text-xs">"xenon:networkTunnel": "{created.id}"</code>. Android
            only.
          </p>
          <div className="mt-3 flex gap-2">
            <Btn
              variant="secondary"
              size="sm"
              onClick={() => void copyWithToast(tunnelCommand(hub, created), 'the command')}
            >
              Copy command
            </Btn>
            <Btn variant="ghost" size="sm" onClick={() => setCreated(null)}>
              Done
            </Btn>
          </div>
        </Panel>
      )}
      {open && (
        <Panel title="New tunnel" style={sectionStyle} noPad>
          <form onSubmit={create} style={formArea}>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <Labeled label="Name">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="tunnel"
                  style={{ ...fieldStyle, width: 220 }}
                />
              </Labeled>
              <Labeled label="Lasts (hours)">
                <input
                  value={hours}
                  inputMode="numeric"
                  onChange={(e) => setHours(e.target.value)}
                  style={{ ...fieldStyle, width: 120 }}
                />
              </Labeled>
            </div>
            <Labeled label="Hosts the phone may reach">
              <textarea
                value={hosts}
                onChange={(e) => setHosts(e.target.value)}
                rows={4}
                placeholder={'staging.corp.example:443\nlocalhost:3000'}
                className="mono"
                style={{ ...fieldStyle, height: 'auto', padding: 8, width: '100%', maxWidth: 520 }}
              />
            </Labeled>
            <p className="m-0 text-xs text-text-muted">
              One host:port per line. The host exact, *.suffix or *; the port a number or *. Up to
              64.
            </p>
            {err && <FieldError>{err}</FieldError>}
            <div style={{ display: 'flex', gap: 8 }}>
              <Btn variant="primary" size="md" disabled={busy}>
                {busy ? 'Creating…' : 'Create tunnel'}
              </Btn>
              <Btn type="button" variant="secondary" size="md" onClick={() => setOpen(false)}>
                Cancel
              </Btn>
            </div>
          </form>
        </Panel>
      )}
      {!open && err && <FieldError>{err}</FieldError>}
      <Panel
        title="Tunnels"
        subtitle={tunnels.loading ? 'Loading…' : 'Open, expired and closed, newest first'}
        style={sectionStyle}
        noPad
      >
        {tunnels.error ? (
          <LoadError error={tunnels.error} />
        ) : tunnels.data.length === 0 ? (
          <div style={{ padding: 16, fontSize: 13, color: 'var(--text-muted)' }}>
            No tunnels yet.
          </div>
        ) : (
          <table className="ds-table">
            <thead>
              <tr>
                <th scope="col">Tunnel</th>
                <th scope="col">Hosts</th>
                <th scope="col">State</th>
                <th scope="col">Ends</th>
                <th scope="col" style={{ width: 120 }}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tunnels.data.map((t) => (
                <tr key={t.id}>
                  <td className="primary">
                    <div>{t.name}</div>
                    <div className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {t.id}
                    </div>
                  </td>
                  <td className="mono" style={{ fontSize: 12 }}>
                    {t.hosts.join(', ')}
                  </td>
                  <td>{tunnelStateLabel(t)}</td>
                  <td className="tabnum">
                    {t.state === 'open' ? relTime(new Date(t.expiresAt).getTime()) : '—'}
                  </td>
                  <td className="actions">
                    {t.state === 'open' && (mine(t) || mayCloseAny) && (
                      <span style={{ display: 'inline-flex', gap: 8 }}>
                        {mine(t) && (
                          <Btn
                            variant="secondary"
                            size="sm"
                            onClick={() => setCreated(t)}
                            title="Show the command to attach the client"
                          >
                            Command
                          </Btn>
                        )}
                        <Btn variant="danger" size="sm" onClick={() => void close(t)}>
                          Close
                        </Btn>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </Page>
  );
}
