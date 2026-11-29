import { expect } from 'chai';
import { trace } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { InMemoryLogRecordExporter, type ReadableLogRecord } from '@opentelemetry/sdk-logs';
import { createLogger } from '../../src/logger';
import {
  initTelemetry,
  logExportActive,
  shutdownTelemetry,
  stripQueryStrings,
} from '../../src/telemetry';

// The stock in-memory exporter forgets its records on shutdown; keep them for the assertions.
class KeepingExporter extends InMemoryLogRecordExporter {
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

// Nothing listens here: traces and metrics fail fast and quietly, logs go to the test's exporter.
const DEAD_ENDPOINT = 'http://127.0.0.1:1';

describe('OTLP log export', () => {
  const saved = {
    logs: process.env.OTEL_LOGS_EXPORTER,
    disabled: process.env.OTEL_SDK_DISABLED,
    endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  };
  let exporter: KeepingExporter;

  beforeEach(() => {
    exporter = new KeepingExporter();
    delete process.env.OTEL_LOGS_EXPORTER;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_SDK_DISABLED;
  });

  afterEach(async () => {
    await shutdownTelemetry();
    for (const [key, value] of [
      ['OTEL_LOGS_EXPORTER', saved.logs],
      ['OTEL_EXPORTER_OTLP_ENDPOINT', saved.endpoint],
      ['OTEL_SDK_DISABLED', saved.disabled],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const start = (endpoint?: string) =>
    initTelemetry({
      serviceName: 'test',
      serviceVersion: '0.0.0',
      otlpEndpoint: endpoint,
      logExporter: exporter,
    });

  // Shutdown flushes the batch processor into the exporter.
  const exported = async (): Promise<ReadableLogRecord[]> => {
    await shutdownTelemetry();
    return exporter.getFinishedLogRecords();
  };

  it('exports the redacted text with its severity and logger scope', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(true);

    createLogger('DeviceRegistry').warn(
      'login {"password":"hunter2"}',
      'Authorization: Bearer abc123',
    );

    const [record, ...rest] = await exported();
    expect(rest).to.have.length(0);
    expect(record.body).to.equal(
      'login {"password":"[REDACTED]"} Authorization: Bearer [REDACTED]',
    );
    expect(record.severityNumber).to.equal(SeverityNumber.WARN);
    expect(record.severityText).to.equal('WARN');
    expect(record.instrumentationScope.name).to.equal('DeviceRegistry');
  });

  it('never exports a query string, absolute or relative', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);

    const log = createLogger('Artifacts');
    log.info('put https://s3.example/b/k?X-Amz-Signature=deadbeef&X-Amz-Credential=abc done');
    log.error('upgrade /xenon/api/v1/devices/u1/screen?token=xst1.secret refused');

    const bodies = (await exported()).map((r) => String(r.body));
    expect(bodies).to.deep.equal([
      'put https://s3.example/b/k?[REDACTED] done',
      'upgrade /xenon/api/v1/devices/u1/screen?[REDACTED] refused',
    ]);
    expect(bodies.join(' ')).not.to.match(/deadbeef|xst1\.secret|X-Amz/);
  });

  it('attaches the active span context to a line logged inside a span', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);

    const log = createLogger('Automation');
    let traceId = '';
    let spanId = '';
    trace.getTracer('test').startActiveSpan('work', (span) => {
      traceId = span.spanContext().traceId;
      spanId = span.spanContext().spanId;
      log.info('inside');
      span.end();
    });
    log.info('outside');

    const [inside, outside] = await exported();
    expect(inside.spanContext?.traceId).to.equal(traceId).and.not.match(/^0+$/);
    expect(inside.spanContext?.spanId).to.equal(spanId);
    expect(outside.spanContext).to.equal(undefined);
  });

  it('exports nothing with an endpoint but no OTEL_LOGS_EXPORTER', async () => {
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('exports nothing with OTEL_LOGS_EXPORTER=otlp but no endpoint', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(undefined);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('exports nothing for another OTEL_LOGS_EXPORTER value', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'console';
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('exports nothing when OTEL_SDK_DISABLED=true', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    process.env.OTEL_SDK_DISABLED = 'true';
    start(DEAD_ENDPOINT);
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('hello');
    expect(await exported()).to.have.length(0);
  });

  it('shuts down even when the collector never answers', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    const hanging = new KeepingExporter();
    hanging.export = () => undefined; // never calls back: the export times out
    initTelemetry({
      serviceName: 'test',
      serviceVersion: '0.0.0',
      otlpEndpoint: DEAD_ENDPOINT,
      logExporter: hanging,
    });
    createLogger('Hub').info('Shutting down Hub...');
    await shutdownTelemetry();
    expect(logExportActive()).to.equal(false);
  }).timeout(10_000);

  it('shuts down when an export fails', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    const failing = new KeepingExporter();
    failing.export = (_records, done) => done({ code: 1, error: new Error('collector down') });
    initTelemetry({
      serviceName: 'test',
      serviceVersion: '0.0.0',
      otlpEndpoint: DEAD_ENDPOINT,
      logExporter: failing,
    });
    createLogger('Hub').info('Shutting down Hub...');
    await shutdownTelemetry();
    expect(logExportActive()).to.equal(false);
  });

  it('starts nothing from the environment alone, as on the admin path', () => {
    // `xenon-hub admin` never calls initTelemetry: env set, logger used, nothing exports.
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = DEAD_ENDPOINT;
    createLogger('Admin').info('created key');
    expect(logExportActive()).to.equal(false);
  });

  it('stops exporting after shutdown', async () => {
    process.env.OTEL_LOGS_EXPORTER = 'otlp';
    start(DEAD_ENDPOINT);
    await shutdownTelemetry();
    expect(logExportActive()).to.equal(false);
    createLogger('Hub').info('after');
    expect(exporter.getFinishedLogRecords()).to.have.length(0);
  });

  it('strips only query strings that carry a value', () => {
    expect(stripQueryStrings('is it ready? yes')).to.equal('is it ready? yes');
    expect(stripQueryStrings('GET /a?b=c&d=e 200')).to.equal('GET /a?[REDACTED] 200');
  });
});
