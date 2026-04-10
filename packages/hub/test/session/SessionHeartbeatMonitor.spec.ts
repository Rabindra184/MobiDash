import { expect } from 'chai';
import * as sinon from 'sinon';
import { SessionHeartbeatMonitor, SessionHealthState } from '../../src/session/SessionHeartbeatMonitor';
import type { HealthCheckResult } from '../../src/session/SessionHeartbeatMonitor';

describe('SessionHeartbeatMonitor', () => {
  let monitor:      SessionHeartbeatMonitor;
  let clock:        sinon.SinonFakeTimers;
  let checkSession: sinon.SinonStub;
  let onDead:       sinon.SinonStub;
  let getActive:    sinon.SinonStub;

  beforeEach(() => {
    clock        = sinon.useFakeTimers();
    checkSession = sinon.stub();
    onDead       = sinon.stub();
    getActive    = sinon.stub();

    monitor = new SessionHeartbeatMonitor({
      intervalMs:           5_000,
      getActiveSessions:    getActive,
      checkSessionHealth:   checkSession,
      onSessionDead:        onDead,
      thresholdDegraded:    1,
      thresholdSuspect:     3,
      thresholdDead:        6,
    });
  });

  afterEach(() => {
    monitor.stop();
    clock.restore();
    sinon.restore();
  });

  it('should not fire onDead for healthy sessions', async () => {
    getActive.returns([{ sessionId: 's1', nodeSocketId: 'sock-1' }]);
    checkSession.resolves({ isHealthy: true });

    monitor.start();
    for (let i = 0; i < 7; i++) {
      await clock.tickAsync(5_000);
    }

    expect(onDead.called).to.be.false;
  });

  it('should fire onDead after 6 consecutive failures (DEAD threshold)', async () => {
    getActive.returns([{ sessionId: 's1', nodeSocketId: 'sock-1' }]);
    checkSession.resolves({
      isHealthy: false,
      errorType: 'DEAD_DRIVER',
      message:   'WebDriver unreachable',
    });

    monitor.start();
    for (let i = 0; i < 6; i++) {
      await clock.tickAsync(5_000);
    }

    expect(onDead.calledOnce).to.be.true;
    expect(onDead.firstCall.args[0]).to.equal('s1');
    expect(onDead.firstCall.args[1]).to.include('DEAD_DRIVER');
  });

  it('should reset failure count on recovery', async () => {
    getActive.returns([{ sessionId: 's1', nodeSocketId: 'sock-1' }]);
    let callCount = 0;
    checkSession.callsFake(async () => {
      callCount++;
      if (callCount <= 4) {
        return { isHealthy: false, errorType: 'IDLE', message: 'No commands' };
      }
      return { isHealthy: true };
    });

    monitor.start();
    for (let i = 0; i < 10; i++) {
      await clock.tickAsync(5_000);
    }

    expect(onDead.called).to.be.false;
  });

  it('should report correct health state progression: HEALTHY -> DEGRADED -> SUSPECT', () => {
    const state1 = monitor.getHealthState('s1', 0);
    expect(state1).to.equal(SessionHealthState.HEALTHY);

    const state2 = monitor.getHealthState('s1', 1);
    expect(state2).to.equal(SessionHealthState.DEGRADED);

    const state3 = monitor.getHealthState('s1', 3);
    expect(state3).to.equal(SessionHealthState.SUSPECT);

    const state4 = monitor.getHealthState('s1', 6);
    expect(state4).to.equal(SessionHealthState.DEAD);
  });

  it('should clean up failure counts for sessions no longer active', async () => {
    getActive.returns([{ sessionId: 's1', nodeSocketId: 'sock-1' }]);
    checkSession.resolves({ isHealthy: false, errorType: 'IDLE', message: 'idle' });

    monitor.start();
    await clock.tickAsync(5_000);

    getActive.returns([]);
    await clock.tickAsync(5_000);

    getActive.returns([{ sessionId: 's1', nodeSocketId: 'sock-1' }]);
    checkSession.resolves({ isHealthy: false, errorType: 'IDLE', message: 'idle' });

    for (let i = 0; i < 5; i++) {
      await clock.tickAsync(5_000);
    }

    expect(onDead.called).to.be.false;
  });
});
