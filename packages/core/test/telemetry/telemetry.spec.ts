import { expect }          from 'chai';
import { initTelemetry, shutdownTelemetry } from '../../src/telemetry';

describe('Telemetry', () => {
  afterEach(async () => { await shutdownTelemetry(); });

  it('should not throw when OTLP endpoint is not configured', () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    expect(() => initTelemetry({ serviceName: 'test', serviceVersion: '0.1.0' })).not.to.throw();
  });

  it('should be idempotent — calling twice does not throw', () => {
    expect(() => {
      initTelemetry({ serviceName: 'test', serviceVersion: '0.1.0' });
      initTelemetry({ serviceName: 'test', serviceVersion: '0.1.0' });
    }).not.to.throw();
  });
});
