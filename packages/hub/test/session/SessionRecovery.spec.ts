import { expect } from 'chai';
import * as sinon from 'sinon';
import { SessionRecovery, RecoverySummary } from '../../src/session/SessionRecovery';

describe('SessionRecovery', () => {
  let recovery:            SessionRecovery;
  let findRunningSessions: sinon.SinonStub;
  let pingNode:            sinon.SinonStub;
  let markSessionFailed:   sinon.SinonStub;
  let markSessionRecovered: sinon.SinonStub;

  beforeEach(() => {
    findRunningSessions  = sinon.stub();
    pingNode             = sinon.stub();
    markSessionFailed    = sinon.stub().resolves();
    markSessionRecovered = sinon.stub().resolves();

    recovery = new SessionRecovery({
      findRunningSessions,
      pingNodeForSession: pingNode,
      markSessionFailed,
      markSessionRecovered,
    });
  });

  afterEach(() => sinon.restore());

  it('should return zero counts when no active sessions exist', async () => {
    findRunningSessions.resolves([]);
    const summary = await recovery.recover();
    expect(summary.total).to.equal(0);
    expect(summary.recovered).to.equal(0);
    expect(summary.failed).to.equal(0);
  });

  it('should recover a session when Node confirms it is alive', async () => {
    findRunningSessions.resolves([
      { id: 's1', nodeId: 'node-1', deviceUdid: 'd1', status: 'running' },
    ]);
    pingNode.resolves(true);

    const summary = await recovery.recover();
    expect(summary.recovered).to.equal(1);
    expect(summary.failed).to.equal(0);
    expect(markSessionRecovered.calledOnceWith('s1')).to.be.true;
    expect(markSessionFailed.called).to.be.false;
  });

  it('should mark session as failed when Node does not respond', async () => {
    findRunningSessions.resolves([
      { id: 's2', nodeId: 'node-1', deviceUdid: 'd2', status: 'running' },
    ]);
    pingNode.resolves(false);

    const summary = await recovery.recover();
    expect(summary.recovered).to.equal(0);
    expect(summary.failed).to.equal(1);
    expect(markSessionFailed.calledOnce).to.be.true;
    expect(markSessionFailed.firstCall.args[0]).to.equal('s2');
    expect(markSessionFailed.firstCall.args[1]).to.include('Hub restarted');
  });

  it('should handle mixed recovery results', async () => {
    findRunningSessions.resolves([
      { id: 's1', nodeId: 'node-1', deviceUdid: 'd1', status: 'running' },
      { id: 's2', nodeId: 'node-2', deviceUdid: 'd2', status: 'running' },
      { id: 's3', nodeId: 'node-1', deviceUdid: 'd3', status: 'running' },
    ]);
    pingNode.withArgs('node-1', 's1').resolves(true);
    pingNode.withArgs('node-2', 's2').resolves(false);
    pingNode.withArgs('node-1', 's3').resolves(true);

    const summary = await recovery.recover();
    expect(summary.total).to.equal(3);
    expect(summary.recovered).to.equal(2);
    expect(summary.failed).to.equal(1);
  });

  it('should handle ping errors gracefully and mark session as failed', async () => {
    findRunningSessions.resolves([
      { id: 's1', nodeId: 'node-1', deviceUdid: 'd1', status: 'running' },
    ]);
    pingNode.rejects(new Error('Connection refused'));

    const summary = await recovery.recover();
    expect(summary.failed).to.equal(1);
    expect(markSessionFailed.calledOnce).to.be.true;
    expect(markSessionFailed.firstCall.args[1]).to.include('Connection refused');
  });
});
