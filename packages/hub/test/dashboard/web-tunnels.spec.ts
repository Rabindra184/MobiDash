import { expect } from 'chai';
import { endsIn, parseHosts, tunnelCommand, tunnelStateLabel } from '../../web/src/tunnelModel';

const base = {
  id: 't-1',
  name: 'staging',
  hosts: ['api.local:8080'],
  createdBy: { type: 'user', id: 'u1' },
  connected: false,
  state: 'open' as const,
  expiresAt: '2026-12-06T10:00:00.000Z',
  closedAt: null,
  closedReason: null,
  createdAt: '2026-12-05T10:00:00.000Z',
};

describe('dashboard: private-network tunnels', () => {
  it('reads hosts typed loosely: newlines, commas and spaces', () => {
    expect(parseHosts('api.local:8080, *.corp:443\n\n*:*')).to.deep.equal({
      hosts: ['api.local:8080', '*.corp:443', '*:*'],
    });
    expect(parseHosts('a.b:1 a.b:1')).to.deep.equal({ hosts: ['a.b:1'] });
  });

  it('refuses an entry without a port, an empty list and more than 64', () => {
    const noPort = parseHosts('api.local');
    expect('error' in noPort && noPort.error).to.contain('api.local');
    expect('error' in parseHosts('  ')).to.equal(true);
    const many = Array.from({ length: 65 }, (_, i) => `h${i}.x:1`).join('\n');
    const tooMany = parseHosts(many);
    expect('error' in tooMany && tooMany.error).to.contain('64');
    const badPort = parseHosts('api.local:http');
    expect('error' in badPort && badPort.error).to.contain('api.local:http');
  });

  it('gives the client command with the tunnel and hosts, never a key', () => {
    const cmd = tunnelCommand('https://hub.example.com', base);
    expect(cmd).to.contain('--tunnel t-1');
    expect(cmd).to.contain('--allow api.local:8080');
    expect(cmd).to.contain('--hub https://hub.example.com');
    expect(cmd).to.contain('packages/tunnel/dist/cli.js');
    expect(cmd).not.to.match(/xk_[A-Za-z0-9]/);
  });

  it('says when an open tunnel ends, in the future, never as a time ago', () => {
    const now = Date.UTC(2026, 11, 5, 10, 0, 0);
    expect(endsIn('2026-12-06T10:00:00.000Z', now)).to.equal('in 1 d');
    expect(endsIn('2026-12-05T21:30:00.000Z', now)).to.equal('in 11 h');
    expect(endsIn('2026-12-05T10:05:30.000Z', now)).to.equal('in 5 min');
    expect(endsIn('2026-12-05T10:00:30.000Z', now)).to.equal('in under a minute');
    expect(endsIn('2026-12-05T09:00:00.000Z', now)).to.equal('now');
  });

  it('labels a tunnel by its state and whether the client is attached', () => {
    expect(tunnelStateLabel({ ...base, connected: true })).to.equal('Open, client attached');
    expect(tunnelStateLabel(base)).to.equal('Open, waiting for the client');
    expect(tunnelStateLabel({ ...base, state: 'expired' })).to.equal('Expired');
    expect(
      tunnelStateLabel({ ...base, state: 'closed', closedReason: 'closed by its creator' }),
    ).to.equal('Closed: closed by its creator');
  });
});
