import { NodeSDK }              from '@opentelemetry/sdk-node';
import { OTLPTraceExporter }    from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter }   from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { Resource }             from '@opentelemetry/resources';

let sdk: NodeSDK | null = null;

export interface TelemetryOptions {
  serviceName:    string;
  serviceVersion: string;
  otlpEndpoint?:  string;
}

export function initTelemetry(opts: TelemetryOptions): void {
  if (sdk) return;

  const endpoint = opts.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    return;
  }

  const resource = new Resource({
    'service.name':    opts.serviceName,
    'service.version': opts.serviceVersion,
  });

  sdk = new NodeSDK({
    resource,
    traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
    metricReader:  new PeriodicExportingMetricReader({
      exporter:    new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
      exportIntervalMillis: 15_000,
    }) as any,
  });

  sdk.start();
}

export async function shutdownTelemetry(): Promise<void> {
  if (sdk) {
    await sdk.shutdown();
    sdk = null;
  }
}
