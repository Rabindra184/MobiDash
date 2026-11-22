import { expect } from 'chai';
import sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { createControlProxyRouter } from '../../src/routers/control-proxy';

describe('Control Proxy Router (Hub)', () => {
  let app: express.Application;
  let mockNodeRegistry: any;
  let mockHttpClient: any;

  beforeEach(() => {
    mockNodeRegistry = {
      findNodeByDeviceUdid: sinon.stub(),
    };
    mockHttpClient = {
      get: sinon.stub(),
      post: sinon.stub(),
    };

    const router = createControlProxyRouter({
      nodeRegistry: mockNodeRegistry,
      httpClient: mockHttpClient,
    });

    app = express();
    app.use(express.json());
    app.use('/xenon/api/control', router);
  });

  it('should proxy POST requests to the correct Node', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.post.resolves({ status: 200, data: { success: true } });

    const res = await request(await listenLocal(app))
      .post('/xenon/api/control/abc123/tap')
      .send({ x: 100, y: 200 });

    expect(res.status).to.equal(200);
    expect(res.body.success).to.be.true;
    expect(mockHttpClient.post.calledOnce).to.be.true;
    expect(mockHttpClient.post.firstCall.args[0]).to.equal(
      'http://10.0.0.5:4724/xenon/api/control/abc123/tap',
    );
  });

  it('forwards HEAD as a GET, never as a POST', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.get.resolves({ status: 200, data: { ok: true } });
    const res = await request(await listenLocal(app)).head('/xenon/api/control/abc123/stream');
    expect(res.status).to.equal(200);
    expect(mockHttpClient.post.called).to.equal(false);
    expect(mockHttpClient.get.firstCall.args[0]).to.equal(
      'http://10.0.0.5:4724/xenon/api/control/abc123/stream',
    );
  });

  it('should proxy GET requests to the correct Node', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.get.resolves({ status: 200, data: { screenshot: 'base64data' } });

    const res = await request(await listenLocal(app)).get('/xenon/api/control/abc123/screenshot');

    expect(res.status).to.equal(200);
    expect(mockHttpClient.get.calledOnce).to.be.true;
  });

  it('should return 404 when no Node owns the device', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns(null);

    const res = await request(await listenLocal(app))
      .post('/xenon/api/control/unknown/tap')
      .send({ x: 10, y: 20 });

    expect(res.status).to.equal(404);
  });

  it('should forward error responses from Node', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.post.rejects({
      response: { status: 500, data: { error: 'Device offline' } },
    });

    const res = await request(await listenLocal(app))
      .post('/xenon/api/control/abc123/tap')
      .send({ x: 10, y: 20 });

    expect(res.status).to.equal(500);
  });

  it('should forward stream proxy GET requests', async () => {
    mockNodeRegistry.findNodeByDeviceUdid.returns({
      id: 'node-1',
      address: 'http://10.0.0.5:4724',
    });
    mockHttpClient.get.resolves({ status: 200, data: { status: 'running', mjpegPort: 9100 } });

    const res = await request(await listenLocal(app)).get(
      '/xenon/api/control/abc123/stream/status',
    );
    expect(res.status).to.equal(200);
  });
});
