import { NodeSDK }              from '@opentelemetry/sdk-node';
import { OTLPTraceExporter }    from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter }   from '@opentelemetry/exporter-metrics-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { Resource }             from '@opentelemetry/resources';
import { context, trace, propagation } from '@opentelemetry/api';
import type { Context, Span } from '@opentelemetry/api';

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

export function injectTraceContext(): Record<string, string> {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier;
}

export function extractTraceContext(carrier: Record<string, string>): Context {
  return propagation.extract(context.active(), carrier);
}

export function createLinkedSpan(name: string, carrier: Record<string, string>): Span {
  const extractedContext = propagation.extract(context.active(), carrier);
  const tracer = trace.getTracer('xenon');
  return tracer.startSpan(name, {}, extractedContext);
}
