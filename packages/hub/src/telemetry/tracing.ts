import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  isSpanContextValid,
  metrics,
  trace,
  type Context,
  type Span,
  type TextMapGetter,
  type TextMapSetter,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

/**
 * OpenTelemetry on the v1 path (docs/adr/0040). Spans go wherever the SDK started by
 * `startHubTelemetry` sends them (`OTEL_EXPORTER_OTLP_ENDPOINT`); with no SDK the API hands back
 * no-op spans, so nothing here costs anything when tracing is off.
 *
 * Attribute and metric names live here only, so dashboards built on them do not drift. Metrics
 * never carry an id (session, udid, user) as an attribute: their series must stay few.
 */
export const ATTR = {
  /** Kept as the plugin spells it, for dashboards built on it. */
  SESSION_ID: 'xenon.session_id',
  APPIUM_SESSION_ID: 'xenon.appium_session_id',
  ORG_ID: 'xenon.org_id',
  DEVICE_UDID: 'xenon.device.udid',
  DEVICE_PLATFORM: 'xenon.device.platform',
  DEVICE_TYPE: 'xenon.device.type',
  COMMAND: 'xenon.command',
  HTTP_METHOD: 'http.request.method',
  HTTP_STATUS: 'http.response.status_code',
  WEBDRIVER_ERROR: 'xenon.webdriver.error',
  STOP_REASON: 'xenon.session.stop_reason',
  RESULT: 'xenon.session.result',
  HEALED: 'xenon.healing.healed',
  HEALING_STRATEGY: 'xenon.healing.result_strategy',
  HEALING_TIER: 'xenon.healing.tier',
} as const;

export const METRIC = {
  SESSIONS_STARTED: 'xenon.sessions.started',
  SESSIONS_ENDED: 'xenon.sessions.ended',
  SESSION_START_MS: 'xenon.session.start_ms',
  COMMANDS: 'xenon.commands',
  COMMAND_MS: 'xenon.command.duration_ms',
  HEALS: 'xenon.healing.heals',
  HEAL_ATTEMPTS: 'xenon.healing.attempts',
  HEAL_MS: 'xenon.healing.duration_ms',
  RECORDING_PARTS: 'xenon.recordings.parts',
  RECORDING_BYTES: 'xenon.recordings.bytes',
  STREAM_STARTS: 'xenon.streams.starts',
  STREAM_START_MS: 'xenon.stream.start_ms',
  STREAMS_DROPPED: 'xenon.streams.dropped',
  STREAM_SLOW_VIEWERS: 'xenon.streams.slow_viewers',
} as const;

const tracer = () => trace.getTracer('xenon-hub');
const meter = () => metrics.getMeter('xenon-hub');

// Instruments are made on first use, after the SDK (if any) registered its meter provider.
let instruments: ReturnType<typeof makeInstruments> | null = null;
function makeInstruments() {
  const m = meter();
  return {
    started: m.createCounter(METRIC.SESSIONS_STARTED, {
      description: 'Appium sessions started, by platform and outcome',
    }),
    ended: m.createCounter(METRIC.SESSIONS_ENDED, {
      description: 'Appium sessions ended, by platform and result',
    }),
    startMs: m.createHistogram(METRIC.SESSION_START_MS, {
      description: 'Time to start an Appium session, including the wait for a device',
      unit: 'ms',
    }),
    commands: m.createCounter(METRIC.COMMANDS, {
      description: 'WebDriver commands, by status class',
    }),
    commandMs: m.createHistogram(METRIC.COMMAND_MS, {
      description: 'WebDriver command time through the Hub',
      unit: 'ms',
    }),
    heals: m.createCounter(METRIC.HEALS, { description: 'Finds answered by self-healing' }),
    healAttempts: m.createCounter(METRIC.HEAL_ATTEMPTS, {
      description: 'Heals a tier ran, by outcome and the tier that healed (none when none did)',
    }),
    healMs: m.createHistogram(METRIC.HEAL_MS, {
      description: 'Time a heal took, all its tiers together',
      unit: 'ms',
    }),
    recordingParts: m.createCounter(METRIC.RECORDING_PARTS, {
      description: 'Session recording parts a Node finished uploading, by outcome and start timing',
    }),
    recordingBytes: m.createCounter(METRIC.RECORDING_BYTES, {
      description: 'Bytes of session recordings stored',
      unit: 'By',
    }),
    streamStarts: m.createCounter(METRIC.STREAM_STARTS, {
      description: 'Device screen streams asked of a Node, by outcome',
    }),
    streamStartMs: m.createHistogram(METRIC.STREAM_START_MS, {
      description: 'Time from asking a Node for a screen stream to its first picture',
      unit: 'ms',
    }),
    streamsDropped: m.createCounter(METRIC.STREAMS_DROPPED, {
      description: 'Screen streams that stopped while someone was watching',
    }),
    slowViewers: m.createCounter(METRIC.STREAM_SLOW_VIEWERS, {
      description: 'Screen viewers disconnected for falling too far behind',
    }),
  };
}
const meters = () => (instruments ??= makeInstruments());

/** For tests: forget the instruments so the next use builds them on the current provider. */
export function resetInstrumentsForTest(): void {
  instruments = null;
}

const propagator = new W3CTraceContextPropagator();

interface Carrier {
  traceparent: string;
  tracestate?: string;
}
const getter: TextMapGetter<Carrier> = {
  keys: (c) => Object.keys(c),
  get: (c, key) => (key === 'traceparent' || key === 'tracestate' ? c[key] : undefined),
};

/**
 * The context a request's W3C `traceparent` (and `tracestate`) names, read by OpenTelemetry's
 * own propagator, so the specification's rules hold (version ff, all-zero ids, malformed values
 * are no context). Anything unreadable is the root context: it never refuses a request.
 */
export function inboundContext(traceparent: unknown, tracestate?: unknown): Context {
  const parent =
    Array.isArray(traceparent) && traceparent.length === 1 ? traceparent[0] : traceparent;
  if (typeof parent !== 'string' || parent.length > 256) return ROOT_CONTEXT;
  const carrier: Carrier = { traceparent: parent.trim() };
  const state = Array.isArray(tracestate) ? tracestate.join(',') : tracestate;
  if (typeof state === 'string' && state.length > 0 && state.length <= 512) {
    carrier.tracestate = state;
  }
  const ctx = propagator.extract(ROOT_CONTEXT, carrier, getter);
  const sc = trace.getSpanContext(ctx);
  return sc && isSpanContextValid(sc) ? ctx : ROOT_CONTEXT;
}

/** A session's create, from the request to Appium's answer: its device wait included. */
export function startSessionCreate(parent: Context): Span {
  return tracer().startSpan('xenon.session.create', { kind: SpanKind.SERVER }, parent);
}

/**
 * The span of a running Appium session, a sibling of its create in the test's trace, ended when
 * the session ends. Its trace id is what the session's history records.
 */
export function startSessionSpan(
  parent: Context,
  attributes: Record<string, string>,
): { span: Span; context: Context } {
  const span = tracer().startSpan('xenon.session', { kind: SpanKind.INTERNAL, attributes }, parent);
  return { span, context: trace.setSpan(parent, span) };
}

/** A span's W3C trace context, as the Node protocol carries it (`trace`). */
// A type, not an interface, so it fits the protocol's open object types.
export type NodeTraceContext = {
  traceparent: string;
  tracestate?: string;
};

const setter: TextMapSetter<Partial<NodeTraceContext>> = {
  set: (carrier, key, value) => {
    if (key === 'traceparent' || key === 'tracestate') carrier[key] = value;
  },
};

/**
 * The trace context to hand a Node with `automation.start` or a tunnel request, so the Node's
 * spans join the same trace (docs/adr/0040). Only to Nodes, never to a client. Null when the span
 * has no valid context (no SDK and no inbound `traceparent`): the Node then starts its own.
 */
export function nodeTraceOf(span: Span): NodeTraceContext | null {
  if (!isSpanContextValid(span.spanContext())) return null;
  const carrier: Partial<NodeTraceContext> = {};
  propagator.inject(trace.setSpan(ROOT_CONTEXT, span), carrier, setter);
  if (!carrier.traceparent) return null;
  return carrier.tracestate
    ? { traceparent: carrier.traceparent, tracestate: carrier.tracestate }
    : { traceparent: carrier.traceparent };
}

export function traceIdOf(span: Span): string | null {
  const sc = span.spanContext();
  return isSpanContextValid(sc) ? sc.traceId : null;
}

/**
 * One WebDriver command through the Hub. Parented by the command's own `traceparent` when it
 * sends one (the test's step), else by its session's span.
 */
export function startCommandSpan(parent: Context, method: string, command: string): Span {
  return tracer().startSpan(
    `xenon.command ${command}`,
    {
      kind: SpanKind.SERVER,
      attributes: { [ATTR.HTTP_METHOD]: method, [ATTR.COMMAND]: command },
    },
    parent,
  );
}

/** End a span with the WebDriver reply's status: 4xx and 5xx are errors with W3C's error code. */
export function endWithReply(span: Span, status: number, error?: string | null): void {
  span.setAttribute(ATTR.HTTP_STATUS, status);
  if (status >= 400) {
    if (error) span.setAttribute(ATTR.WEBDRIVER_ERROR, error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: error ?? `status ${status}` });
  }
  span.end();
}

/**
 * The WebDriver route of a path, without ids: `/session/:id/element/:id/click`. Span names and
 * metrics never carry an id.
 */
const MAX_ROUTE_SEGMENT = 64;

export function routeOf(rest: string): string {
  const path = rest.split('?')[0] || '/';
  return (
    path
      .split('/')
      .map((part, i, all) => {
        if (!part) return part;
        const before = all[i - 1] ?? '';
        // A cookie's, attribute's, property's or CSS property's name is the test's own.
        if (['cookie', 'attribute', 'property', 'css'].includes(before)) return ':name';
        // An id follows these words in WebDriver routes.
        const id = ['element', 'elements', 'shadow', 'frame', 'window'].includes(before)
          ? /^[A-Za-z0-9._-]{8,}$/.test(part)
          : /^[0-9a-fA-F-]{16,}$/.test(part);
        if (id) return ':id';
        // Anything this long is not a route word.
        return part.length > MAX_ROUTE_SEGMENT ? ':seg' : part;
      })
      .join('/') || '/'
  );
}

export function countSessionStart(platform: string, outcome: 'started' | 'failed', ms: number) {
  meters().started.add(1, { platform, outcome });
  if (outcome === 'started') meters().startMs.record(ms, { platform });
}

export function countSessionEnd(platform: string, result: string) {
  meters().ended.add(1, { platform, result });
}

export function countCommand(status: number, ms: number) {
  const status_class = `${Math.floor(status / 100)}xx`;
  meters().commands.add(1, { status_class });
  meters().commandMs.record(ms, { status_class });
}

export function countHeal(strategy: string) {
  meters().heals.add(1, { strategy });
}

/**
 * A heal a tier ran: `healed` with the tier that found it; `none` when the tiers found nothing;
 * `error` when it broke, ran out of time or the client left (tier `none` for both). A find no
 * tier reached (a locator never learnt, a cooldown, nothing allowed) is not counted.
 */
export function recordHealAttempt(outcome: 'healed' | 'none' | 'error', tier: string, ms: number) {
  meters().healAttempts.add(1, { outcome, tier });
  meters().healMs.record(ms, { outcome, tier });
}

/**
 * A recording part a Node said it uploaded: `stored` (verified, its bytes counted) or `rejected`.
 * `exact` when the Node sent when its first frame was (ADR-0037), else `approximate`.
 */
export function recordRecordingPart(
  outcome: 'stored' | 'rejected',
  timing: 'exact' | 'approximate',
  bytes: number,
) {
  meters().recordingParts.add(1, { outcome, timing });
  if (outcome === 'stored' && bytes > 0) meters().recordingBytes.add(bytes, { timing });
}

/** A screen stream's start (STR-012): `started` with its time to the first picture, or why not. */
export function recordStreamStart(
  outcome: 'started' | 'node_refused' | 'open_timeout',
  ms?: number,
) {
  meters().streamStarts.add(1, { outcome });
  if (outcome === 'started' && ms !== undefined) meters().streamStartMs.record(ms);
}

export function recordStreamDropped() {
  meters().streamsDropped.add(1);
}

export function recordSlowViewer() {
  meters().slowViewers.add(1);
}
