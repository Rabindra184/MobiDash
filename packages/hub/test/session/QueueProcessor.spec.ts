import { expect } from 'chai';
import * as sinon from 'sinon';
import { QueueProcessor } from '../../src/session/QueueProcessor';
import type { QueueSummary, QueueStatus } from '../../src/session/QueueProcessor';

describe('QueueProcessor', () => {
  let clock:           sinon.SinonFakeTimers;
  let findExpired:     sinon.SinonStub;
  let markFailed:      sinon.SinonStub;
  let getAllPending:    sinon.SinonStub;
  let getDeviceCounts: sinon.SinonStub;
  let getAvgDuration:  sinon.SinonStub;
  let processor:       QueueProcessor;

  beforeEach(() => {
    clock           = sinon.useFakeTimers(Date.now());
    findExpired     = sinon.stub();
    markFailed      = sinon.stub().resolves();
    getAllPending    = sinon.stub();
    getDeviceCounts = sinon.stub();
    getAvgDuration  = sinon.stub();

    processor = new QueueProcessor({
      intervalMs:              10_000,
      findExpiredEntries:      findExpired,
      markPendingFailed:       markFailed,
      getAllPendingSessions:   getAllPending,
      getDeviceCountsByPlatform: getDeviceCounts,
      getAverageSessionDuration: getAvgDuration,
    });
  });

  afterEach(() => {
    processor.stop();
    clock.restore();
    sinon.restore();
  });

  it('should mark expired PendingSession entries as FAILED', async () => {
    findExpired.resolves([
      { id: 1, capabilityId: 'cap-1', capability: '{}', createdAt: 1000, timeoutAt: 2000 },
      { id: 2, capabilityId: 'cap-2', capability: '{}', createdAt: 1000, timeoutAt: 3000 },
    ]);

    processor.start();
    await clock.tickAsync(10_000);

    expect(markFailed.calledTwice).to.be.true;
    expect(markFailed.firstCall.args[0]).to.equal(1);
    expect(markFailed.secondCall.args[0]).to.equal(2);
  });

  it('should not mark anything if no entries are expired', async () => {
    findExpired.resolves([]);

    processor.start();
    await clock.tickAsync(10_000);

    expect(markFailed.called).to.be.false;
  });

  it('getQueueSummary should return platform breakdown and queue depth', async () => {
    getAllPending.resolves([
      { id: 1, capabilityId: 'c1', capability: '{"platformName":"android"}', createdAt: 100 },
      { id: 2, capabilityId: 'c2', capability: '{"platformName":"android"}', createdAt: 200 },
      { id: 3, capabilityId: 'c3', capability: '{"platformName":"ios"}',     createdAt: 300 },
    ]);
    getAvgDuration.resolves(300_000);

    const summary = await processor.getQueueSummary();
    expect(summary.total).to.equal(3);
    expect(summary.byPlatform['android'].count).to.equal(2);
    expect(summary.byPlatform['ios'].count).to.equal(1);
    expect(summary.byPlatform['android'].avgDurationMs).to.equal(300_000);
  });

  it('getQueueStatus should return position and estimated wait for a capabilityId', async () => {
    getAllPending.resolves([
      { id: 1, capabilityId: 'c1', capability: '{"platformName":"android"}', createdAt: 100 },
      { id: 2, capabilityId: 'c2', capability: '{"platformName":"android"}', createdAt: 200 },
    ]);
    getDeviceCounts.resolves({ matched: 5, available: 0 });
    getAvgDuration.resolves(300_000);

    const status = await processor.getQueueStatus('c2');
    expect(status).to.not.be.null;
    expect(status!.position).to.equal(2);
    expect(status!.totalInQueue).to.equal(2);
    expect(status!.platform).to.equal('android');
    expect(status!.etaInMs).to.be.greaterThan(0);
  });

  it('getQueueStatus should return null for unknown capabilityId', async () => {
    getAllPending.resolves([]);
    const status = await processor.getQueueStatus('nonexistent');
    expect(status).to.be.null;
  });
});
