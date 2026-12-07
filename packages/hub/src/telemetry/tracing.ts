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
import { platformOf } from '../healing/locatorMatch';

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
  /** How a lease-only session's request settled: `ALLOCATED`, `FAILED`, `TIMED_OUT`, `CANCELLED`. */
  REQUEST_OUTCOME: 'xenon.session.request_outcome',
  /** `lease` (POST /xenon/api/v1/sessions) or `webdriver` (/wd/hub). Also a metric attribute. */
  PATH: 'xenon.session.path',
  HEALING_TIER: 'xenon.healing.tier',
  /** `xenon:actionEffect`'s result word on the command span: `changed`, `no_effect`, `unknown`. */
  COMMAND_EFFECT: 'xenon.command.effect',
  /** Milliseconds an action effect check added to the command (not part of its duration metric). */
  COMMAND_CHECK_MS: 'xenon.command.check_ms',
} as const;

/** The way a session came in: a metric attribute, never an id. */
export type SessionPath = 'lease' | 'webdriver';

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
      description: 'Sessions started, by platform, outcome and path (lease or webdriver)',
    }),
    ended: m.createCounter(METRIC.SESSIONS_ENDED, {
      description: 'Sessions ended, by platform, result and path (lease or webdriver)',
    }),
    startMs: m.createHistogram(METRIC.SESSION_START_MS, {
      description: 'Time to start a session, including the wait for a device',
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

/**
 * The `traceparent` of a context in the normalised W3C form (version 00, lower-case hex, two
 * flag digits), or null when the context carries no valid span. This is what a queued
 * request stores, so its spans join the right trace whichever Hub process serves or ends it.
 * `tracestate` is not kept.
 */
export function traceparentOf(ctx: Context): string | null {
  const sc = trace.getSpanContext(ctx);
  if (!sc || !isSpanContextValid(sc)) return null;
  // Written here, not by the propagator's inject: it writes flags of 0x10 and above as three
  // digits (`0ff`), which no reader accepts back.
  const flags = (sc.traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${sc.traceId}-${sc.spanId}-${flags}`;
}

/** The trace id a stored `traceparent` names, or null. */
export function traceIdOfParent(traceparent: string | null | undefined): string | null {
  if (!traceparent) return null;
  return trace.getSpanContext(inboundContext(traceparent))?.traceId ?? null;
}

/**
 * A lease-only session's create (POST /xenon/api/v1/sessions), from its intake to its grant or
 * its failure. A request may wait in the queue and be served by another Hub process or after a
 * restart, so nothing is held in memory: the span is written when the request settles, starting
 * at its `queued_at`, parented by the `traceparent` stored with it.
 *
 * Returns the `traceparent` the session's own span is later parented by: the inbound one, so the
 * session is a sibling of its create in the test's trace (as on /wd/hub); without one, the create
 * itself, so a session still has one trace from its request to its end. Null when neither is a
 * valid context (no SDK and no inbound header).
 */
export function recordLeaseSessionCreate(input: {
  traceParent: string | null;
  queuedAt: Date;
  outcome: 'ALLOCATED' | 'FAILED' | 'TIMED_OUT' | 'CANCELLED';
  reason?: string | null;
  attributes?: Record<string, string>;
}): string | null {
  const parent = inboundContext(input.traceParent);
  const end = new Date();
  // The queue's clock is the database's: never let the span end before it starts.
  const start = input.queuedAt.getTime() <= end.getTime() ? input.queuedAt : end;
  const span = tracer().startSpan(
    'xenon.session.create',
    {
      kind: SpanKind.SERVER,
      startTime: start,
      attributes: {
        ...input.attributes,
        [ATTR.PATH]: 'lease',
        [ATTR.REQUEST_OUTCOME]: input.outcome,
      },
    },
    parent,
  );
  if (input.outcome === 'FAILED' || input.outcome === 'TIMED_OUT') {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: (input.reason ?? input.outcome).slice(0, 200),
    });
  }
  if (input.reason) span.setAttribute(ATTR.STOP_REASON, input.reason.slice(0, 200));
  span.end(end);
  return traceparentOf(parent) ?? traceparentOf(trace.setSpan(ROOT_CONTEXT, span));
}

/**
 * A lease-only session's own span, written once when its end commits (by whichever Hub process
 * or sweep ended it), from its `Session.startTime` to its end, parented by the stored context.
 */
export function recordLeaseSession(input: {
  traceParent: string | null;
  startTime: Date;
  endTime: Date;
  result: string;
  reason?: string | null;
  attributes?: Record<string, string>;
}): void {
  const start =
    input.startTime.getTime() <= input.endTime.getTime() ? input.startTime : input.endTime;
  const span = tracer().startSpan(
    'xenon.session',
    {
      kind: SpanKind.INTERNAL,
      startTime: start,
      attributes: { ...input.attributes, [ATTR.PATH]: 'lease', [ATTR.RESULT]: input.result },
    },
    inboundContext(input.traceParent),
  );
  if (input.reason) span.setAttribute(ATTR.STOP_REASON, input.reason.slice(0, 200));
  if (input.result === 'failed') {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: (input.reason ?? 'failed').slice(0, 200),
    });
  }
  span.end(input.endTime);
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

/**
 * A metric's platform label: `android`, `ios` or `other`. A client's `platformName` is free text,
 * and a label taken from it unchecked would make series without bound.
 */
export function platformLabel(platform: string | null | undefined): 'android' | 'ios' | 'other' {
  return platformOf(platform) ?? 'other';
}

/** `path` was added with lease-only sessions (XEN-188); `webdriver` is every earlier series. */
export function countSessionStart(
  platform: string,
  outcome: 'started' | 'failed',
  ms: number,
  path: SessionPath = 'webdriver',
) {
  const label = platformLabel(platform);
  meters().started.add(1, { platform: label, outcome, path });
  if (outcome === 'started') meters().startMs.record(ms, { platform: label, path });
}

export function countSessionEnd(platform: string, result: string, path: SessionPath = 'webdriver') {
  meters().ended.add(1, { platform: platformLabel(platform), result, path });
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
