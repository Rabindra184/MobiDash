import { expect } from 'chai';
import * as sinon from 'sinon';
import { WebhookDispatcher } from '../../src/webhooks/WebhookDispatcher';

const hook = (id: string, organizationId: string) => ({
  id,
  url: `https://${id}.example.com`,
  type: 'generic',
  events: '["session.start"]',
  active: true,
  organizationId,
});

describe('WebhookDispatcher organisation scoping', () => {
  let httpPost: sinon.SinonStub;
  let dispatcher: WebhookDispatcher;

  beforeEach(() => {
    httpPost = sinon.stub().resolves({ status: 200 });
    const registry: any = {
      // Returns every org's hooks: the dispatcher must not rely on the registry to filter.
      findByEvent: sinon.stub().resolves([hook('hook-a', 'org_default'), hook('hook-b', 'org_b')]),
    };
    const log: any = {
      logAttempt: sinon.stub().resolves(),
      markSuccess: sinon.stub().resolves(),
      markFailed: sinon.stub().resolves(),
    };
    dispatcher = new WebhookDispatcher(registry, httpPost, log, { backoffBaseMs: 0 });
  });

  it("delivers an org_b event only to org B's hook", async () => {
    await dispatcher.dispatch('session.start', { sessionId: 's1', orgId: 'org_b' });
    expect(httpPost.args.map((a) => a[0])).to.deep.equal(['https://hook-b.example.com']);
  });

  it('treats an event with no orgId as the default organisation', async () => {
    await dispatcher.dispatch('session.start', { sessionId: 's1' });
    expect(httpPost.args.map((a) => a[0])).to.deep.equal(['https://hook-a.example.com']);
  });
});
