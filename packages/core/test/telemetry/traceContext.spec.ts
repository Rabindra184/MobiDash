import { expect } from 'chai';
import { context, trace, SpanKind, propagation } from '@opentelemetry/api';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { SimpleSpanProcessor, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { injectTraceContext, extractTraceContext, createLinkedSpan } from '../../src/telemetry';

describe('Trace context propagation', () => {
  let provider: NodeTracerProvider;
  let exporter: InMemorySpanExporter;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider();
    provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
    provider.register();
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });

  afterEach(async () => {
    await provider.shutdown();
  });

  it('should round-trip inject then extract — child span shares parent traceId', () => {
    const tracer = trace.getTracer('test');

    const parentSpan = tracer.startSpan('hub:allocate_session', { kind: SpanKind.SERVER });
    const parentCtx = trace.setSpan(context.active(), parentSpan);

    let carrier: Record<string, string> = {};
    context.with(parentCtx, () => {
      carrier = injectTraceContext();
    });

    parentSpan.end();

    expect(carrier).to.have.property('traceparent');
    expect(carrier['traceparent']).to.be.a('string');

    const childSpan = createLinkedSpan('node:session_allocate', carrier);
    const childTraceId = childSpan.spanContext().traceId;
    const parentTraceId = parentSpan.spanContext().traceId;
    childSpan.end();

    expect(childTraceId).to.equal(parentTraceId);
  });

  it('should return empty carrier when no active span exists', () => {
    const carrier = injectTraceContext();
    expect(carrier).to.be.an('object');
  });

  it('should create an independent span when carrier is empty', () => {
    const span = createLinkedSpan('orphan:span', {});
    expect(span).to.exist;
    expect(span.spanContext().traceId).to.be.a('string');
    span.end();
  });
});
