// packages/node/test/control/ControlRouter.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import express from 'express';
import request from 'supertest';
import { createControlRouter } from '../../src/control/ControlRouter';
import { listenLocal } from '../support/listenLocal';

describe('ControlRouter', () => {
  let app: express.Application;
  let mockResolver: any;
  let mockAndroidStream: any;
  let mockIOSStream: any;
  let mockProxyCache: any;

  const mockDevice = { udid: 'abc123', platform: 'android', host: 'localhost' };
  const mockManager = {
    platform: 'android',
    tap: sinon.stub().resolves(),
    swipe: sinon.stub().resolves(),
    typeText: sinon.stub().resolves(),
    pressKey: sinon.stub().resolves(),
    getScreenshot: sinon.stub().resolves('iVBOR...base64data'),
    getClipboard: sinon.stub().resolves('clipboard content'),
    setClipboard: sinon.stub().resolves(),
    touchAndHold: sinon.stub().resolves(),
    lock: sinon.stub().resolves(),
    unlock: sinon.stub().resolves(),
    installApp: sinon.stub().resolves(),
    uninstallApp: sinon.stub().resolves(),
    listApps: sinon.stub().resolves([{ bundleId: 'com.example', name: 'Example' }]),
    getLogs: sinon.stub().resolves('device log output'),
    executeShell: sinon.stub().resolves('shell output'),
  };

  beforeEach(() => {
    sinon.resetHistory();
    // Reset every stub on the shared mockManager explicitly — sinon.resetHistory()
    // only covers the default sandbox, and in-suite ordering has proven unreliable.
    for (const fn of Object.values(mockManager)) {
      if (typeof fn === 'object' && fn !== null && typeof (fn as any).resetHistory === 'function') {
        (fn as any).resetHistory();
      }
    }
    mockResolver = {
      resolve: sinon.stub().resolves({ device: mockDevice, manager: mockManager }),
    };
    mockAndroidStream = {
      getStreamStatus: sinon.stub().returns(undefined),
      startStream: sinon.stub().resolves({ mjpegPort: 9100 }),
      stopStream: sinon.stub().resolves(),
      updateViewerCount: sinon.stub(),
    };
    mockIOSStream = {
      getStreamStatus: sinon.stub().returns(undefined),
      startStream: sinon.stub().resolves({ wdaPort: 8100, mjpegPort: 9100 }),
      stopStream: sinon.stub().resolves(),
      updateViewerCount: sinon.stub(),
    };
    mockProxyCache = {
      getOrCreate: sinon.stub().returns({ proxyRequest: sinon.stub(), url: 'http://127.0.0.1:9100' }),
      remove: sinon.stub(),
    };

    const router = createControlRouter({
      resolver: mockResolver,
      androidStream: mockAndroidStream,
      iosStream: mockIOSStream,
      proxyCache: mockProxyCache,
    });

    app = express();
    app.use(express.json());
    app.use('/control', router);
  });

  describe('POST /:udid/tap', () => {
    it('should tap at coordinates', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/tap').send({ x: 100, y: 200 });
      expect(res.status).to.equal(200);
      expect(res.body.success).to.be.true;
      expect(mockManager.tap.calledWith('abc123', 100, 200)).to.be.true;
    });

    it('should return 404 for unknown device', async () => {
      mockResolver.resolve.resolves(null);
      const res = await request(await listenLocal(app)).post('/control/unknown/tap').send({ x: 10, y: 20 });
      expect(res.status).to.equal(404);
    });
  });

  describe('POST /:udid/swipe', () => {
    it('should swipe between coordinates', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/swipe').send({ x: 10, y: 20, endX: 300, endY: 400, duration: 500 });
      expect(res.status).to.equal(200);
      expect(mockManager.swipe.calledWith('abc123', 10, 20, 300, 400, 500)).to.be.true;
    });
  });

  describe('POST /:udid/text', () => {
    it('should type text', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/text').send({ text: 'hello' });
      expect(res.status).to.equal(200);
      expect(mockManager.typeText.calledWith('abc123', 'hello')).to.be.true;
    });
  });

  describe('POST /:udid/keyevent', () => {
    it('should send key event', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/keyevent').send({ keyCode: 'enter' });
      expect(res.status).to.equal(200);
      expect(mockManager.pressKey.calledWith('abc123', 'enter')).to.be.true;
    });
  });

  describe('GET /:udid/screenshot', () => {
    it('should return base64 screenshot', async () => {
      const res = await request(await listenLocal(app)).get('/control/abc123/screenshot');
      expect(res.status).to.equal(200);
      expect(res.body.screenshot).to.be.a('string');
    });

    it('should use cached stream frame when available', async () => {
      mockAndroidStream.getStreamStatus.returns({
        status: 'running',
        latestFrame: Buffer.from('fakeJPEG'),
      });
      // Explicit reset immediately before the action guards against any stub
      // call leakage from adjacent tests when the full suite runs.
      mockManager.getScreenshot.resetHistory();
      const res = await request(await listenLocal(app)).get('/control/abc123/screenshot');
      expect(res.status).to.equal(200);
      expect(res.body.screenshot).to.equal(Buffer.from('fakeJPEG').toString('base64'));
      // Should NOT call manager.getScreenshot
      expect(mockManager.getScreenshot.called).to.be.false;
    });
  });

  describe('GET /:udid/clipboard', () => {
    it('should return clipboard content', async () => {
      const res = await request(await listenLocal(app)).get('/control/abc123/clipboard');
      expect(res.status).to.equal(200);
      expect(res.body.content).to.equal('clipboard content');
    });
  });

  describe('POST /:udid/clipboard', () => {
    it('should set clipboard content', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/clipboard').send({ content: 'new content' });
      expect(res.status).to.equal(200);
      expect(mockManager.setClipboard.calledWith('abc123', 'new content')).to.be.true;
    });
  });

  describe('POST /:udid/lock', () => {
    it('should lock device', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/lock');
      expect(res.status).to.equal(200);
      expect(mockManager.lock.calledWith('abc123')).to.be.true;
    });
  });

  describe('POST /:udid/unlock', () => {
    it('should unlock device', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/unlock');
      expect(res.status).to.equal(200);
      expect(mockManager.unlock.calledWith('abc123')).to.be.true;
    });
  });

  describe('POST /:udid/install', () => {
    it('should install app by path', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/install').send({ appPath: '/tmp/app.apk' });
      expect(res.status).to.equal(200);
      expect(mockManager.installApp.calledWith('abc123', '/tmp/app.apk')).to.be.true;
    });
  });

  describe('POST /:udid/uninstall', () => {
    it('should uninstall app by bundleId', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/uninstall').send({ bundleId: 'com.example' });
      expect(res.status).to.equal(200);
      expect(mockManager.uninstallApp.calledWith('abc123', 'com.example')).to.be.true;
    });
  });

  describe('GET /:udid/apps', () => {
    it('should list installed apps', async () => {
      const res = await request(await listenLocal(app)).get('/control/abc123/apps');
      expect(res.status).to.equal(200);
      expect(res.body).to.be.an('array');
      expect(res.body[0].bundleId).to.equal('com.example');
    });
  });

  describe('GET /:udid/logs', () => {
    it('should return device logs', async () => {
      const res = await request(await listenLocal(app)).get('/control/abc123/logs');
      expect(res.status).to.equal(200);
      expect(res.body.logs).to.equal('device log output');
    });
  });

  describe('POST /:udid/shell', () => {
    it('should execute shell command', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/shell').send({ command: 'ls' });
      expect(res.status).to.equal(200);
      expect(res.body.output).to.equal('shell output');
    });

    it('should require command field', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/shell').send({});
      expect(res.status).to.equal(400);
    });
  });

  describe('POST /:udid/touchAndHold', () => {
    it('should touch and hold', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/touchAndHold').send({ x: 50, y: 60, duration: 2000 });
      expect(res.status).to.equal(200);
      expect(mockManager.touchAndHold.calledWith('abc123', 50, 60, 2000)).to.be.true;
    });
  });

  describe('Stream endpoints', () => {
    it('POST /:udid/stream/start should start stream', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/stream/start');
      expect(res.status).to.equal(200);
      expect(res.body.success).to.be.true;
      expect(res.body.mjpegPort).to.equal(9100);
    });

    it('POST /:udid/stream/stop should stop stream', async () => {
      const res = await request(await listenLocal(app)).post('/control/abc123/stream/stop');
      expect(res.status).to.equal(200);
      expect(res.body.success).to.be.true;
    });

    it('GET /:udid/stream/status should return status', async () => {
      const res = await request(await listenLocal(app)).get('/control/abc123/stream/status');
      expect(res.status).to.equal(200);
      expect(res.body.udid).to.equal('abc123');
      expect(res.body.status).to.equal('stopped');
    });
  });

  describe('GET /:udid/omni-scan', () => {
    it('should return 501 when OmniVision is not configured', async () => {
      const res = await request(await listenLocal(app)).get('/control/abc123/omni-scan');
      expect(res.status).to.equal(501);
    });
  });

  describe('GET /:udid/inspector/snapshot', () => {
    it('should return 501 when Inspector is not configured', async () => {
      const res = await request(await listenLocal(app)).get('/control/abc123/inspector/snapshot');
      expect(res.status).to.equal(501);
    });
  });
});
