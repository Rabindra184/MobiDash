/**
 * An Appium session counts as one from its device's grant, not only once Appium answers: a
 * lease-only route (the dashboard's network control, docs/adr/0032) must refuse it while
 * Appium and WebDriverAgent still start.
 */
import { expect } from 'chai';
import { AutomationService } from '../../src/automation/AutomationService';
import { CommandError } from '../../src/node-gateway/NodeGateway';
import type { Principal } from '../../src/auth/principal';

const ME = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
} as unknown as Principal;

describe('AutomationService: an Appium session while it starts', () => {
  it('is an Appium session from the grant until its create answers', async () => {
    let started!: () => void;
    const reached = new Promise<void>((r) => (started = r));
    let fail!: (err: Error) => void;
    const ended: string[] = [];
    // Anything the create path asks of the database answers nothing.
    const db: any = new Proxy(
      {},
      {
        get: () =>
          new Proxy(
            {},
            {
              get: () => async () => null,
            },
          ),
      },
    );
    const automation = new AutomationService({
      db,
      gateway: {
        isConnected: () => true,
        supports: () => false,
        sendCommand: (_node: string, cmd: any) => {
          if (cmd.commandType !== 'automation.start') return Promise.resolve({});
          started();
          return new Promise((_resolve, reject) => (fail = reject));
        },
      } as any,
      sessions: {
        create: async () => ({
          status: 'ALLOCATED',
          sessionId: 'ses_1',
          leaseId: 'lease_1',
          fencingToken: 1n,
          expiresAt: new Date(Date.now() + 60_000),
          device: {
            id: 'd1',
            udid: 'emu-5554',
            nodeId: 'n1',
            platform: 'android',
            host: 'h',
          },
        }),
        end: async (id: string) => {
          ended.push(id);
          return true;
        },
      } as any,
      startTimeoutMs: 5_000,
    });

    expect(automation.isAppiumSession('ses_1')).to.equal(false);
    const reply = automation.newSession(ME, {
      capabilities: {
        alwaysMatch: { platformName: 'Android', 'appium:automationName': 'UiAutomator2' },
      },
    });
    await reached;
    expect(automation.isAppiumSession('ses_1')).to.equal(true);
    expect(automation.isAppiumSession('ses_other')).to.equal(false);

    fail(new CommandError('failed', 'automation.start: appium did not start', 'appium_failed'));
    expect((await reply).status).to.be.at.least(400);
    expect(automation.isAppiumSession('ses_1')).to.equal(false);
  });
});
