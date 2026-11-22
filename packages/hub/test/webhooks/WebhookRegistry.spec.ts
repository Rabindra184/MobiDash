import { expect } from 'chai';
import * as sinon from 'sinon';
import { WebhookRegistry } from '../../src/webhooks/WebhookRegistry';

describe('WebhookRegistry', () => {
  let registry: WebhookRegistry;
  let prismaStub: any;

  beforeEach(() => {
    prismaStub = {
      webhookConfig: {
        findMany: sinon.stub().resolves([]),
        findUnique: sinon.stub(),
        create: sinon.stub(),
        delete: sinon.stub(),
        deleteMany: sinon.stub(),
        updateMany: sinon.stub().resolves({ count: 0 }),
        findFirst: sinon.stub().resolves(null),
        update: sinon.stub(),
      },
    };
    registry = new WebhookRegistry(prismaStub);
  });

  it('should create a webhook config', async () => {
    const input = {
      url: 'https://hooks.slack.com/services/XXX',
      events: ['session.start', 'session.end', 'device.offline'],
      type: 'slack',
    };
    const created = { id: 'wh-1', ...input, events: JSON.stringify(input.events), active: true };
    prismaStub.webhookConfig.create.resolves(created);

    const result = await registry.create(input.url, input.events, input.type);
    expect(result.id).to.equal('wh-1');
    expect(prismaStub.webhookConfig.create.calledOnce).to.be.true;
    const createData = prismaStub.webhookConfig.create.firstCall.args[0].data;
    expect(createData.url).to.equal(input.url);
    expect(JSON.parse(createData.events)).to.deep.equal(input.events);
  });

  it('should require url and events', async () => {
    try {
      await registry.create('', [], 'generic');
      expect.fail('Should have thrown');
    } catch (err: any) {
      expect(err.message).to.include('url');
    }
  });

  it('should list all webhook configs', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://example.com/hook', events: '["session.start"]', active: true },
    ];
    prismaStub.webhookConfig.findMany.resolves(configs);

    const result = await registry.list();
    expect(result).to.have.length(1);
    expect(result[0].id).to.equal('wh-1');
  });

  it('should delete a webhook config', async () => {
    prismaStub.webhookConfig.deleteMany.resolves({ count: 1 });

    expect(await registry.delete('wh-1', 'org_default')).to.equal(true);
    expect(prismaStub.webhookConfig.deleteMany.calledOnce).to.be.true;
    expect(prismaStub.webhookConfig.deleteMany.firstCall.args[0]).to.deep.include({
      where: { id: 'wh-1', organizationId: 'org_default' },
    });
  });

  it('should get active configs matching a specific event type', async () => {
    const configs = [
      { id: 'wh-1', url: 'https://example.com/hook', events: '["session.start","device.offline"]', active: true },
      { id: 'wh-2', url: 'https://other.com/hook', events: '["session.end"]', active: true },
    ];
    prismaStub.webhookConfig.findMany.resolves(configs);

    const matching = await registry.findByEvent('session.start');
    expect(matching).to.have.length(1);
    expect(matching[0].id).to.equal('wh-1');
  });

  it('scopes getById and toggleActive by organisation', async () => {
    await registry.getById('wh-1', 'org_b');
    expect(prismaStub.webhookConfig.findFirst.firstCall.args[0]).to.deep.equal({
      where: { id: 'wh-1', organizationId: 'org_b' },
    });
    expect(await registry.toggleActive('wh-1', false, 'org_b')).to.equal(null);
    expect(prismaStub.webhookConfig.updateMany.firstCall.args[0].where).to.deep.equal({
      id: 'wh-1',
      organizationId: 'org_b',
    });
  });
});
