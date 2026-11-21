// packages/hub/test/dashboard/DashboardEventHandler.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { DashboardEventHandler } from '../../src/dashboard/DashboardEventHandler';

describe('DashboardEventHandler', () => {
  let handler: DashboardEventHandler;
  let mockPrisma: any;
  let mockBroadcaster: any;
  let mockMetrics: any;
  let mockFailureAnalysis: any;

  beforeEach(() => {
    mockPrisma = {
      session: {
        create: sinon.stub().resolves({}),
        update: sinon.stub().resolves({}),
        findFirst: sinon.stub(),
      },
      sessionLog: {
        create: sinon.stub().resolves({}),
        findFirst: sinon.stub().resolves(null),
      },
      log: {
        create: sinon.stub().resolves({}),
      },
      build: {
        findFirst: sinon.stub().resolves({ id: 'b1', name: 'Default Build' }),
        create: sinon.stub().resolves({ id: 'b1', name: 'Default Build' }),
      },
    };
    mockBroadcaster = {
      emitSessionStarted: sinon.stub(),
      emitSessionStopped: sinon.stub(),
      emitSessionCommand: sinon.stub(),
      emitDeviceAdded: sinon.stub(),
      emitDeviceRemoved: sinon.stub(),
      emitDeviceStatusChanged: sinon.stub(),
      emitHealingAttempt: sinon.stub(),
      emitHealingSuccess: sinon.stub(),
    };
    mockMetrics = {
      incrementSessionStart: sinon.stub(),
      incrementSessionSuccess: sinon.stub(),
      incrementSessionFailure: sinon.stub(),
      incrementHealingAttempt: sinon.stub(),
      incrementHealingSuccess: sinon.stub(),
    };
    mockFailureAnalysis = {
      analyzeSessionFailure: sinon.stub().resolves(),
    };

    handler = new DashboardEventHandler(
      mockPrisma,
      mockBroadcaster,
      mockMetrics,
      mockFailureAnalysis,
    );
  });

  describe('onSessionStarted', () => {
    it('should persist session and broadcast to dashboard', async () => {
      await handler.onSessionStarted({
        sessionId: 's1',
        buildName: 'CI Build',
        deviceUdid: 'd1',
        devicePlatform: 'android',
        deviceName: 'Pixel 7',
        nodeId: 'n1',
      });

      expect(mockPrisma.session.create.calledOnce).to.be.true;
      expect(mockBroadcaster.emitSessionStarted.calledOnce).to.be.true;
      expect(mockBroadcaster.emitSessionStarted.firstCall.args[0]).to.equal('org_default');
      expect(mockMetrics.incrementSessionStart.calledOnce).to.be.true;
    });
  });

  describe('organisation routing', () => {
    it("broadcasts a session start to the event's organisation", async () => {
      await handler.onSessionStarted({
        sessionId: 's2',
        buildName: 'CI Build',
        deviceUdid: 'd1',
        devicePlatform: 'android',
        deviceName: 'Pixel 7',
        nodeId: 'n1',
        organizationId: 'org_b',
      });
      expect(mockPrisma.session.create.firstCall.args[0].data.organizationId).to.equal('org_b');
      expect(mockBroadcaster.emitSessionStarted.firstCall.args[0]).to.equal('org_b');
    });

    it("broadcasts a session stop to the session row's organisation", async () => {
      mockPrisma.session.findFirst.resolves({
        id: 's1',
        status: 'running',
        organizationId: 'org_b',
      });
      await handler.onSessionStopped('s1');
      expect(mockBroadcaster.emitSessionStopped.firstCall.args[0]).to.equal('org_b');
    });

    it("broadcasts a device event to the device's organisation", () => {
      handler.onDeviceAdded({ udid: 'd1', platform: 'ios', organizationId: 'org_b' });
      expect(mockBroadcaster.emitDeviceAdded.firstCall.args[0]).to.equal('org_b');
    });
  });

  describe('onSessionStopped', () => {
    it('should mark session as SUCCESS when no errors found', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });
      mockPrisma.sessionLog.findFirst.resolves(null); // no failed commands

      await handler.onSessionStopped('s1');

      const updateData = mockPrisma.session.update.firstCall.args[0].data;
      expect(updateData.status).to.equal('success');
      expect(mockBroadcaster.emitSessionStopped.calledOnce).to.be.true;
      expect(mockMetrics.incrementSessionSuccess.calledOnce).to.be.true;
    });

    it('should mark session as FAILED when error commands exist', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });
      mockPrisma.sessionLog.findFirst.resolves({
        commandName: 'click',
        response: '{"value":{"error":"element not found"}}',
      });

      await handler.onSessionStopped('s1');

      const updateData = mockPrisma.session.update.firstCall.args[0].data;
      expect(updateData.status).to.equal('failed');
      expect(mockMetrics.incrementSessionFailure.calledOnce).to.be.true;
      expect(mockFailureAnalysis.analyzeSessionFailure.calledWith('s1')).to.be.true;
    });

    it('should respect explicit status override', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });

      await handler.onSessionStopped('s1', 'failed', 'crash detected');

      const updateData = mockPrisma.session.update.firstCall.args[0].data;
      expect(updateData.status).to.equal('failed');
      expect(updateData.failureReason).to.equal('crash detected');
    });

    it('should be idempotent — skip duplicate stop calls', async () => {
      mockPrisma.session.findFirst.resolves({ id: 's1', status: 'running' });

      // First call starts processing
      const p1 = handler.onSessionStopped('s1');
      // Second call should be skipped
      const p2 = handler.onSessionStopped('s1');
      await Promise.all([p1, p2]);

      // Only one update should happen
      expect(mockPrisma.session.update.callCount).to.equal(1);
    });
  });

  describe('onCommandLogged', () => {
    it('should persist command log and broadcast', async () => {
      await handler.onCommandLogged({
        sessionId: 's1',
        commandName: 'click',
        body: '{}',
        response: '{"value": null}',
        isSuccess: true,
        isError: false,
        method: 'POST',
        url: '/session/s1/element/e1/click',
      });

      expect(mockPrisma.sessionLog.create.calledOnce).to.be.true;
      expect(mockBroadcaster.emitSessionCommand.calledOnce).to.be.true;
    });

    it('should increment healing metrics when healing info present', async () => {
      await handler.onCommandLogged({
        sessionId: 's1',
        commandName: 'click',
        body: '{}',
        response: '{"value": null}',
        isSuccess: true,
        isError: false,
        method: 'POST',
        url: '/session/s1/element/e1/click',
        isHealed: true,
        originalSelector: '#btn',
        healedSelector: '//button',
        healingConfidence: 0.9,
      });

      expect(mockMetrics.incrementHealingAttempt.calledOnce).to.be.true;
      expect(mockMetrics.incrementHealingSuccess.calledOnce).to.be.true;
    });
  });

  describe('onDeviceAdded / onDeviceRemoved', () => {
    it('should broadcast device_added event', () => {
      handler.onDeviceAdded({ udid: 'd1', platform: 'ios', name: 'iPhone 15' });
      expect(mockBroadcaster.emitDeviceAdded.calledOnce).to.be.true;
    });

    it('should broadcast device_removed event', () => {
      handler.onDeviceRemoved({ udid: 'd1' });
      expect(mockBroadcaster.emitDeviceRemoved.calledOnce).to.be.true;
    });
  });
});
