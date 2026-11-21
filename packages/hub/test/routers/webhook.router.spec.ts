import { expect } from 'chai';
import * as sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { createWebhookRouter } from '../../src/routers/webhook.router';

function makeRegistry() {
  return {
    list: sinon
      .stub()
      .resolves([
        {
          id: 'wh-1',
          url: 'https://example.com/hook',
          type: 'slack',
          events: '["session.start"]',
          active: true,
        },
      ]),
    create: sinon
      .stub()
      .resolves({
        id: 'wh-new',
        url: 'https://new.com',
        type: 'generic',
        events: '["session.end"]',
        active: true,
      }),
    delete: sinon.stub().resolves(true),
    getById: sinon.stub().resolves(null),
  };
}

function makeDispatcher() {
  return {
    deliverToUrl: sinon.stub().resolves(),
  };
}

describe('Webhook router', () => {
  let app: express.Application;
  let registry: ReturnType<typeof makeRegistry>;
  let dispatcher: ReturnType<typeof makeDispatcher>;

  beforeEach(() => {
    registry = makeRegistry();
    dispatcher = makeDispatcher();
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.principal = { orgId: 'org_b' };
      next();
    });
    app.use('/xenon/api/webhooks', createWebhookRouter(registry as any, dispatcher as any));
  });

  afterEach(() => sinon.restore());

  it('GET / should list webhook configs with parsed events', async () => {
    const res = await request(await listenLocal(app)).get('/xenon/api/webhooks');
    expect(res.status).to.equal(200);
    expect(res.body).to.be.an('array');
    expect(res.body[0].events).to.deep.equal(['session.start']);
    expect(registry.list.calledOnceWith('org_b')).to.be.true;
  });

  it('POST / should create a webhook when url + events are valid', async () => {
    const res = await request(await listenLocal(app))
      .post('/xenon/api/webhooks')
      .send({ url: 'https://new.com', events: ['session.end'], type: 'generic' });
    expect(res.status).to.equal(201);
    expect(
      registry.create.calledOnceWith(
        'https://new.com',
        ['session.end'],
        'generic',
        undefined,
        'org_b',
      ),
    ).to.be.true;
    expect(res.body.events).to.deep.equal(['session.end']);
  });

  it('POST / should 400 when events is not an array', async () => {
    const res = await request(await listenLocal(app))
      .post('/xenon/api/webhooks')
      .send({ url: 'https://new.com' });
    expect(res.status).to.equal(400);
    expect(registry.create.called).to.be.false;
  });

  it('DELETE /:id should return 204', async () => {
    const res = await request(await listenLocal(app)).delete('/xenon/api/webhooks/wh-1');
    expect(res.status).to.equal(204);
    expect(registry.delete.calledOnceWith('wh-1', 'org_b')).to.be.true;
  });

  it("DELETE /:id should 404 for another organisation's webhook", async () => {
    registry.delete.resolves(false);
    const res = await request(await listenLocal(app)).delete('/xenon/api/webhooks/wh-other');
    expect(res.status).to.equal(404);
  });

  it('POST /test should deliver a test event to a URL', async () => {
    const res = await request(await listenLocal(app))
      .post('/xenon/api/webhooks/test')
      .send({ url: 'https://test.com', type: 'slack' });
    expect(res.status).to.equal(200);
    expect(res.body.success).to.be.true;
    expect(dispatcher.deliverToUrl.calledOnce).to.be.true;
    expect(dispatcher.deliverToUrl.firstCall.args[0]).to.equal('https://test.com');
    expect(dispatcher.deliverToUrl.firstCall.args[1]).to.equal('slack');
    expect(dispatcher.deliverToUrl.firstCall.args[2]).to.equal('test.ping');
  });

  it('POST /test should 400 when url is missing', async () => {
    const res = await request(await listenLocal(app))
      .post('/xenon/api/webhooks/test')
      .send({});
    expect(res.status).to.equal(400);
    expect(dispatcher.deliverToUrl.called).to.be.false;
  });
});
