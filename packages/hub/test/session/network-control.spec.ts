/**
 * `POST /xenon/api/v1/sessions/:id/network`: a held device's network profile or airplane mode,
 * for a lease-only session (docs/adr/0032), checked before the Node sees it and answered from
 * what the Node read back.
 */
import { expect } from 'chai';
import type { Principal } from '../../src/auth/principal';
import { CommandError } from '../../src/node-gateway/NodeGateway';
import {
  NetworkControlError,
  NetworkControlService,
  parseNetworkChange,
} from '../../src/session/NetworkControlService';

const ME = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
} as unknown as Principal;

function refusal(fn: () => unknown): NetworkControlError {
  try {
    fn();
  } catch (err) {
    if (err instanceof NetworkControlError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

describe('network control: the body', () => {
  it('takes a profile with optional packet loss, or airplane mode', () => {
    expect(parseNetworkChange({ profile: 'Offline' })).to.deep.equal({
      kind: 'profile',
      profile: 'Offline',
      lossPpm: 0,
    });
    expect(parseNetworkChange({ profile: '3G', packetLoss: 5 })).to.deep.equal({
      kind: 'profile',
      profile: '3G',
      lossPpm: 50_000,
    });
    expect(parseNetworkChange({ airplane: false })).to.deep.equal({
      kind: 'airplane',
      enabled: false,
    });
  });

  it('refuses anything else as invalid_request', () => {
    for (const body of [
      null,
      [],
      {},
      { profile: '5G' },
      { profile: 'Normal', packetLoss: 5 },
      { profile: 'Offline', packetLoss: 1 },
      { profile: 'Edge', packetLoss: 51 },
      { airplane: 'yes' },
      { airplane: true, profile: 'Normal' },
      { profile: 'Normal', extra: 1 },
    ]) {
      const err = refusal(() => parseNetworkChange(body));
      expect([err.status, err.code], JSON.stringify(body)).to.deep.equal([400, 'invalid_request']);
    }
  });
});

describe('network control: the service', () => {
  const sent: any[] = [];
  const audited: any[] = [];
  function service(
    over: {
      platform?: string;
      capabilities?: string[];
      reply?: any;
      error?: Error;
      appium?: string[];
      /** Sessions /wd/hub stored as Appium sessions (`session_requests.webdriver`). */
      webdriver?: string[];
      supports?: string[];
      creator?: string;
    } = {},
  ) {
    sent.length = 0;
    audited.length = 0;
    return new NetworkControlService({
      sessions: {
        originOf: async (id) =>
          id === 'missing'
            ? null
            : {
                createdByType: 'user',
                createdById: over.creator ?? 'u1',
                webdriver: (over.webdriver ?? []).includes(id),
              },
      },
      leases: {
        findActiveByOwner: async () =>
          ({
            lease: { fencingToken: 7n },
            device: { id: 'd1', udid: 'emu-1', nodeId: 'n1', platform: over.platform ?? 'android' },
          }) as any,
      },
      gateway: {
        isConnected: () => true,
        supports: (_n: string, c: string) =>
          (over.supports ?? ['device.network', 'network.loss']).includes(c),
        sendCommand: async (_n: string, cmd: any) => {
          sent.push(cmd);
          if (over.error) throw over.error;
          return over.reply ?? {};
        },
      } as any,
      capabilitiesOf: async () =>
        JSON.stringify(over.capabilities ?? ['network.offline', 'network.airplane']),
      automation: { isAppiumSession: (id: string) => (over.appium ?? []).includes(id) },
      audit: { record: async (e: any) => void audited.push(e) } as any,
    });
  }
  const reject = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (err) {
      if (err instanceof NetworkControlError) return err;
      throw err;
    }
    throw new Error('expected a refusal');
  };

  it("sends device.network under the lease's token and answers what the Node shaped", async () => {
    const answer = await service({ reply: { app_traffic: 'shaped', via: 'console' } }).change(
      ME,
      's1',
      { profile: '3G' },
    );
    expect(sent[0]).to.include({ commandType: 'device.network', deviceUdid: 'emu-1' });
    expect(sent[0].fencingToken).to.equal(7n);
    expect(sent[0].params).to.deep.equal({ profile: '3G' });
    expect(answer).to.deep.equal({
      network: { profile: '3G', appTraffic: 'shaped', via: 'console' },
    });
    expect(audited[0]).to.include({ action: 'session.network_change', outcome: 'success' });
  });

  it('sends packet loss in parts per million', async () => {
    await service().change(ME, 's1', { profile: 'Edge', packetLoss: 2.5 });
    expect(sent[0].params).to.deep.equal({ profile: 'Edge', loss_ppm: 25_000 });
  });

  it("says when a real phone's traffic was not shaped", async () => {
    const answer: any = await service({
      reply: { app_traffic: 'none', not_applied: { reason: 'no_app_package', message: 'm' } },
    }).change(ME, 's1', { profile: '4G' });
    expect(answer.network.appTraffic).to.equal('none');
    expect(answer.network.notApplied.reason).to.equal('no_app_package');
  });

  it('switches airplane mode only when the Node reads it back', async () => {
    expect(
      await service({ reply: { airplane: true } }).change(ME, 's1', { airplane: true }),
    ).to.deep.equal({ airplane: true });
    const err = await reject(service({ reply: {} }).change(ME, 's1', { airplane: true }));
    expect([err.status, err.code]).to.deep.equal([502, 'not_confirmed']);
  });

  it('refuses an iPhone before anything is sent', async () => {
    for (const body of [{ profile: 'Offline' }, { airplane: true }]) {
      const err = await reject(service({ platform: 'ios' }).change(ME, 's1', body));
      expect([err.status, err.code]).to.deep.equal([501, 'unsupported']);
    }
    expect(sent).to.have.length(0);
  });

  it('refuses what the device did not report it can do', async () => {
    const err = await reject(service({ capabilities: [] }).change(ME, 's1', { airplane: true }));
    expect([err.status, err.code]).to.deep.equal([501, 'unsupported']);
    expect(sent).to.have.length(0);
    expect(audited[0]).to.include({ outcome: 'failure', reason: 'unsupported' });
  });

  it('refuses an Appium session, whose network is its own', async () => {
    const err = await reject(service({ appium: ['s1'] }).change(ME, 's1', { profile: 'Offline' }));
    expect([err.status, err.code]).to.deep.equal([409, 'appium_session']);
  });

  it('refuses a session stored as Appium that this Hub does not hold, as after a restart', async () => {
    const err = await reject(service({ webdriver: ['s1'] }).change(ME, 's1', { profile: '3G' }));
    expect([err.status, err.code]).to.deep.equal([409, 'appium_session']);
    expect(sent).to.deep.equal([]);
  });

  it('refuses an Appium session before reading the body', async () => {
    const err = await reject(service({ webdriver: ['s1'] }).change(ME, 's1', {}));
    expect([err.status, err.code]).to.deep.equal([409, 'appium_session']);
  });

  it('refuses packet loss to a Node that adds none', async () => {
    const err = await reject(
      service({ supports: ['device.network'] }).change(ME, 's1', { profile: '3G', packetLoss: 5 }),
    );
    expect([err.status, err.code]).to.deep.equal([501, 'not_supported_by_node']);
  });

  it("answers another person's session 403 and an unknown one 404", async () => {
    expect(
      (await reject(service({ creator: 'u2' }).change(ME, 's1', { airplane: true }))).status,
    ).to.equal(403);
    expect((await reject(service().change(ME, 'missing', { airplane: true }))).status).to.equal(
      404,
    );
  });

  it('answers 409 while the Node has not recorded the radios yet', async () => {
    const err = await reject(
      service({
        error: new CommandError('failed', 'device.network: not recorded yet', 'no_record'),
      }).change(ME, 's1', { airplane: true }),
    );
    expect([err.status, err.code]).to.deep.equal([409, 'no_record']);
  });

  it('says the outcome is unknown when the Node stopped answering after it may have acted', async () => {
    // A timeout is one the Node may have acted on (CommandError.outcomeUnknown).
    const timedOut = new CommandError('timeout', 'device.network: timed out');
    const err = await reject(service({ error: timedOut }).change(ME, 's1', { airplane: true }));
    expect([err.status, err.code]).to.deep.equal([504, 'timeout']);
    expect(err.extra).to.deep.equal({ outcomeUnknown: true });
  });

  it("passes the Node's refusal on with its code", async () => {
    const err = await reject(
      service({
        error: new CommandError('failed', 'device.network: airplane mode is on', 'airplane_on'),
      }).change(ME, 's1', { profile: 'Offline' }),
    );
    expect([err.status, err.code, err.message]).to.deep.equal([
      409,
      'airplane_on',
      'airplane mode is on',
    ]);
  });
});
