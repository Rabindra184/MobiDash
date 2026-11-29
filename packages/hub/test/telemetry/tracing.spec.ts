/**
 * The v1 path's tracing helpers (ADR-0040): W3C trace context read by OpenTelemetry's own rules,
 * WebDriver routes named without ids, spans parented as a trace viewer expects.
 */
import { expect } from 'chai';
import { ROOT_CONTEXT, SpanStatusCode, metrics, trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  countSessionEnd,
  countSessionStart,
  endWithReply,
  inboundContext,
  resetInstrumentsForTest,
  traceparentOf,
  routeOf,
  startCommandSpan,
  startSessionSpan,
  traceIdOf,
} from '../../src/telemetry/tracing';

const TRACE = '0af7651916cd43dd8448eb211c80319c';
const PARENT = 'b7ad6b7169203331';
const TP = `00-${TRACE}-${PARENT}-01`;

describe('tracing on the v1 path', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
  before(() => trace.setGlobalTracerProvider(provider));
  after(() => trace.disable());
  beforeEach(() => exporter.reset());

  it('joins a valid traceparent and ignores anything malformed', () => {
    expect(trace.getSpanContext(inboundContext(TP))?.traceId).to.equal(TRACE);
    expect(trace.getSpanContext(inboundContext([TP]))?.traceId).to.equal(TRACE);
    for (const bad of [
      undefined,
      '',
      'nonsense',
      `ff-${TRACE}-${PARENT}-01`,
      `00-${'0'.repeat(32)}-${PARENT}-01`,
      [TP, TP],
      42,
    ]) {
      expect(inboundContext(bad)).to.equal(ROOT_CONTEXT);
    }
  });

  it('names WebDriver routes without ids', () => {
    expect(routeOf('/element/0D4C2B3A-ffff-1111-2222-aaaaaaaaaaaa/click')).to.equal(
      '/element/:id/click',
    );
    expect(routeOf('/source')).to.equal('/source');
    expect(routeOf('')).to.equal('/');
    expect(routeOf('/execute/sync?x=1')).to.equal('/execute/sync');
    expect(routeOf('/window/CDwindow-1234567890')).to.equal('/window/:id');
  });

  it("puts a session in the test's trace and its commands under it", () => {
    const parent = inboundContext(TP);
    const { span, context } = startSessionSpan(parent, { 'xenon.session_id': 's1' });
    expect(traceIdOf(span)).to.equal(TRACE);
    const command = startCommandSpan(context, 'POST', '/element');
    endWithReply(command, 404, 'no such element');
    span.end();
    const [cmd, session] = exporter.getFinishedSpans();
    expect(cmd.name).to.equal('xenon.command /element');
    expect(cmd.parentSpanId).to.equal(session.spanContext().spanId);
    expect(session.parentSpanId).to.equal(PARENT);
    expect(cmd.status.code).to.equal(SpanStatusCode.ERROR);
    expect(cmd.attributes).to.include({
      'http.response.status_code': 404,
      'xenon.webdriver.error': 'no such element',
    });
  });

  it('stores a traceparent in its normalised form, and nothing for no context', () => {
    expect(traceparentOf(inboundContext(`  ${TP} `))).to.equal(TP);
    expect(traceparentOf(inboundContext('nonsense'))).to.equal(null);
    expect(traceparentOf(ROOT_CONTEXT)).to.equal(null);
    // Every flag set: two digits, and read back as it was written.
    const all = `00-${TRACE}-${PARENT}-ff`;
    expect(traceparentOf(inboundContext(all))).to.equal(all);
    expect(
      trace.getSpanContext(inboundContext(traceparentOf(inboundContext(all))))?.traceFlags,
    ).to.equal(0xff);
  });

  it('counts sessions by path, lease or webdriver, and never by id', () => {
    const seen: { name: string; attributes: Record<string, unknown> }[] = [];
    const instrument = (name: string) => ({
      add: (_: number, attributes: Record<string, unknown>) => seen.push({ name, attributes }),
      record: (_: number, attributes: Record<string, unknown>) => seen.push({ name, attributes }),
    });
    const meter = { createCounter: instrument, createHistogram: instrument };
    metrics.setGlobalMeterProvider({ getMeter: () => meter } as any);
    resetInstrumentsForTest();
    try {
      countSessionStart('android', 'started', 12, 'lease');
      countSessionEnd('android', 'failed', 'lease');
      countSessionStart('ios', 'failed', 3);
      countSessionEnd('ios', 'success');
      countSessionEnd('Commodore 64', 'success');
    } finally {
      metrics.disable();
      resetInstrumentsForTest();
    }
    expect(seen).to.deep.equal([
      {
        name: 'xenon.sessions.started',
        attributes: { platform: 'android', outcome: 'started', path: 'lease' },
      },
      { name: 'xenon.session.start_ms', attributes: { platform: 'android', path: 'lease' } },
      {
        name: 'xenon.sessions.ended',
        attributes: { platform: 'android', result: 'failed', path: 'lease' },
      },
      {
        name: 'xenon.sessions.started',
        attributes: { platform: 'ios', outcome: 'failed', path: 'webdriver' },
      },
      {
        name: 'xenon.sessions.ended',
        attributes: { platform: 'ios', result: 'success', path: 'webdriver' },
      },
      // A client's free text never becomes a series of its own.
      {
        name: 'xenon.sessions.ended',
        attributes: { platform: 'other', result: 'success', path: 'webdriver' },
      },
    ]);
  });
});
