// packages/hub/test/dashboard/DashboardBroadcaster.spec.ts
import { expect } from 'chai';
import sinon from 'sinon';
import { DashboardBroadcaster, DashboardEvents, joinOrgRoom } from '../../src/dashboard/DashboardBroadcaster';

describe('DashboardBroadcaster', () => {
  let broadcaster: DashboardBroadcaster;
  let mockIo: any;

  beforeEach(() => {
    const namespace: any = {
      to: sinon.stub().returnsThis(),
      emit: sinon.stub(),
    };
    mockIo = {
      of: sinon.stub().returns(namespace),
      to: namespace.to,
      emit: namespace.emit,
      _ns: namespace,
    };
    broadcaster = new DashboardBroadcaster(mockIo);
  });

  it('should emit session_started to the organisation room', () => {
    broadcaster.emitSessionStarted('org_default', { id: 's1', status: 'running' });
    expect(mockIo.to.calledWith('org:org_default')).to.be.true;
    expect(mockIo.emit.calledWith(DashboardEvents.SESSION_STARTED)).to.be.true;
  });

  it('should emit session_stopped with status and failure_reason', () => {
    broadcaster.emitSessionStopped('org_default', { id: 's1', status: 'failed', failure_reason: 'crash' });
    expect(mockIo.emit.calledWith(DashboardEvents.SESSION_STOPPED)).to.be.true;
    const payload = mockIo.emit.firstCall.args[1];
    expect(payload.status).to.equal('failed');
    expect(payload.failure_reason).to.equal('crash');
  });

  it('should emit session_command with session_id', () => {
    broadcaster.emitSessionCommand('org_default', { session_id: 's1', command_name: 'click' });
    expect(mockIo.emit.calledWith(DashboardEvents.SESSION_COMMAND)).to.be.true;
  });

  it('should emit device_added', () => {
    broadcaster.emitDeviceAdded('org_default', { udid: 'd1', platform: 'android' });
    expect(mockIo.emit.calledWith(DashboardEvents.DEVICE_ADDED)).to.be.true;
  });

  it('should emit device_removed', () => {
    broadcaster.emitDeviceRemoved('org_default', { udid: 'd1' });
    expect(mockIo.emit.calledWith(DashboardEvents.DEVICE_REMOVED)).to.be.true;
  });

  it('should emit device_status_changed', () => {
    broadcaster.emitDeviceStatusChanged('org_default', { udid: 'd1', busy: true });
    expect(mockIo.emit.calledWith(DashboardEvents.DEVICE_STATUS_CHANGED)).to.be.true;
  });

  it('should emit node_connected and node_disconnected', () => {
    broadcaster.emitNodeConnected('org_default', { host: '10.0.0.1' });
    expect(mockIo.emit.calledWith(DashboardEvents.NODE_CONNECTED)).to.be.true;

    broadcaster.emitNodeDisconnected('org_default', { host: '10.0.0.1' });
    expect(mockIo.emit.calledWith(DashboardEvents.NODE_DISCONNECTED)).to.be.true;
  });

  it('should emit healing_attempt with tier info', () => {
    broadcaster.emitHealingAttempt('org_default', {
      session_id: 's1',
      selector: '#btn',
      tier: 3,
    });
    expect(mockIo.emit.calledWith(DashboardEvents.HEALING_ATTEMPT)).to.be.true;
    const payload = mockIo.emit.firstCall.args[1];
    expect(payload.tier).to.equal(3);
  });

  it('should emit healing_success', () => {
    broadcaster.emitHealingSuccess('org_default', {
      session_id: 's1',
      original_selector: '#btn',
      healed_selector: '//button[@id="btn"]',
      confidence: 0.92,
      tier: 3,
    });
    expect(mockIo.emit.calledWith(DashboardEvents.HEALING_SUCCESS)).to.be.true;
  });

  describe('joinOrgRoom', () => {
    it("joins the principal's organisation room", () => {
      const socket: any = {
        data: { principal: { orgId: 'org_b' } },
        join: sinon.stub(),
        disconnect: sinon.stub(),
      };
      joinOrgRoom(socket);
      expect(socket.join.calledOnceWith('org:org_b')).to.be.true;
      expect(socket.disconnect.called).to.be.false;
    });

    it('disconnects a socket with no principal instead of joining any room', () => {
      const socket: any = { data: {}, join: sinon.stub(), disconnect: sinon.stub() };
      joinOrgRoom(socket);
      expect(socket.join.called).to.be.false;
      expect(socket.disconnect.calledOnce).to.be.true;
    });
  });
});
