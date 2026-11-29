import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
} from '@opentelemetry/sdk-logs';
import { SeverityNumber } from '@opentelemetry/api-logs';
import { Resource } from '@opentelemetry/resources';
import { setLogSink, type LogLevel, type LogSink } from '../logger';

let sdk: NodeSDK | null = null;
let loggerProvider: LoggerProvider | null = null;

export interface TelemetryOptions {
  serviceName: string;
  serviceVersion: string;
  otlpEndpoint?: string;
  /**
   * Where log records go when log export is on; tests pass an in-memory exporter. It never turns
   * export on by itself: `OTEL_LOGS_EXPORTER=otlp` and an endpoint still decide.
   */
  logExporter?: LogRecordExporter;
}

/**
 * Logs leave the machine only when asked for twice: an OTLP endpoint, and `OTEL_LOGS_EXPORTER=otlp`.
 * An endpoint alone exports traces and metrics, as before. `OTEL_SDK_DISABLED=true` stops the
 * SDK's traces and metrics, so it stops our own log provider too.
 */
export function logExportEnabled(endpoint: string | undefined, env = process.env): boolean {
  const flag = (name: string) => (env[name] ?? '').trim().toLowerCase();
  return (
    !!endpoint && flag('OTEL_LOGS_EXPORTER') === 'otlp' && flag('OTEL_SDK_DISABLED') !== 'true'
  );
}

// Constitution 13: the queue is bounded; when the collector is slow or gone, records past it are
// dropped, never held.
const LOG_BATCH = {
  maxQueueSize: 2048,
  maxExportBatchSize: 512,
  scheduledDelayMillis: 5_000,
  // Short: the Hub's shutdown waits on the last export before it exits.
  exportTimeoutMillis: 3_000,
} as const;

const SEVERITY: Record<LogLevel, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

/**
 * The console path's redaction has already run. On top of it, a URL's query string never leaves
 * the machine: signed artifact URLs and stream tokens carry their secret there.
 */
export function stripQueryStrings(text: string): string {
  return text.replace(/\?[^\s"'<>`]*=[^\s"'<>`]*/g, '?[REDACTED]');
}

function otlpLogSink(provider: LoggerProvider): LogSink {
  return (level, scope, text) => {
    // `emit` takes the active context, so a line logged inside a span carries its trace and span id.
    provider.getLogger(scope).emit({
      severityNumber: SEVERITY[level],
      severityText: level.toUpperCase(),
      body: stripQueryStrings(text),
    });
  };
}

export function initTelemetry(opts: TelemetryOptions): void {
  if (sdk) return;

  const endpoint = opts.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    return;
  }

  const resource = new Resource({
    'service.name': opts.serviceName,
    'service.version': opts.serviceVersion,
  });

  sdk = new NodeSDK({
    resource,
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
      exportIntervalMillis: 15_000,
    }) as any,
  });

  sdk.start();

  if (logExportEnabled(endpoint)) {
    // Our own provider, not the SDK's global one: only the Hub's logger, after redaction, can
    // write to it, never a library emitting through the logs API.
    const exporter = opts.logExporter ?? new OTLPLogExporter({ url: `${endpoint}/v1/logs` });
    loggerProvider = new LoggerProvider({ resource });
    loggerProvider.addLogRecordProcessor(new BatchLogRecordProcessor(exporter, LOG_BATCH));
    setLogSink(otlpLogSink(loggerProvider));
  }
}

/** Whether this process is exporting its logs (only after `initTelemetry`, never from env alone). */
export function logExportActive(): boolean {
  return loggerProvider !== null;
}

export async function shutdownTelemetry(): Promise<void> {
  setLogSink(null);
  if (loggerProvider) {
    const provider = loggerProvider;
    loggerProvider = null;
    // A collector that is down or slow must not stop the SDK's own shutdown, nor the Hub's exit
    // that waits on this.
    try {
      await provider.shutdown();
    } catch {
      // The records still queued are lost, as the bounded queue would drop them anyway.
    }
  }
  if (sdk) {
    await sdk.shutdown();
    sdk = null;
  }
}
