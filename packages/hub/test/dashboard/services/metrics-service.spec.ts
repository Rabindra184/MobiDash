import { expect } from 'chai';
import sinon from 'sinon';
import { MetricsService } from '../../../src/dashboard/services/metrics-service';

describe('MetricsService', () => {
  let service: MetricsService;
  let mockPrisma: any;

  beforeEach(() => {
    mockPrisma = {
      webConfig: {
        findUnique: sinon.stub(),
        upsert: sinon.stub(),
      },
    };
    service = new MetricsService(mockPrisma);
  });

  it('should increment session start counter', async () => {
    mockPrisma.webConfig.findUnique.resolves(null);
    mockPrisma.webConfig.upsert.resolves({});

    await service.incrementSessionStart();

    expect(mockPrisma.webConfig.upsert.calledOnce).to.be.true;
    const args = mockPrisma.webConfig.upsert.firstCall.args[0];
    expect(args.where.name).to.equal('metric_session_starts');
    expect(args.create.value).to.equal('1');
  });

  it('should increment existing counter value', async () => {
    mockPrisma.webConfig.findUnique.resolves({ name: 'metric_session_starts', value: '5' });
    mockPrisma.webConfig.upsert.resolves({});

    await service.incrementSessionStart();

    const args = mockPrisma.webConfig.upsert.firstCall.args[0];
    expect(args.update.value).to.equal('6');
  });

  it('should produce Prometheus-compatible metrics output', async () => {
    mockPrisma.webConfig.findUnique.callsFake(async (q: any) => {
      const map: Record<string, string> = {
        metric_session_starts: '10',
        metric_session_successes: '8',
        metric_session_failures: '2',
        metric_healing_attempts: '3',
        metric_healing_successes: '2',
      };
      return map[q.where.name] ? { value: map[q.where.name] } : null;
    });

    const output = await service.getMetrics({ activeSessions: 1, totalDevices: 5, busyDevices: 2, offlineDevices: 0 });
    expect(output).to.include('xenon_sessions_total{status="started"} 10');
    expect(output).to.include('xenon_sessions_total{status="success"} 8');
    expect(output).to.include('xenon_devices_total 5');
    expect(output).to.include('xenon_healing_total{status="attempt"} 3');
  });
});
