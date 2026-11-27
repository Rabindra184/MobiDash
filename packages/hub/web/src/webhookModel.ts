// v1 webhooks (ADR-0028) as the dashboard sees them. No React and no network here, so the rules
// can be tested on their own (test/dashboard/web-webhooks.spec.ts).

import type { Tone } from './enrollmentModel';

/** One webhook from `/xenon/api/v1/webhooks`. `url` is `scheme://host/…`: the rest is a secret. */
export interface WebhookView {
  id: string;
  name: string;
  url: string;
  events: string[];
  format: string;
  template: string | null;
  active: boolean;
  disabledReason: string | null;
  createdAt: string;
  updatedAt: string;
  health: {
    consecutiveFailures: number;
    failingSince: string | null;
    pausedUntil: string | null;
    lastSuccessAt: string | null;
    lastFailureAt: string | null;
  };
  backlog: { waiting: number; full: boolean };
}

export interface DeliveryView {
  id: string;
  eventId: string;
  event: string;
  status: string;
  attempts: number;
  payload: unknown;
  createdAt: string;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  responseStatus: number | null;
  error: string | null;
}

export interface WebhookTestResult {
  delivered: boolean;
  event: string;
  status: number | null;
  error: string | null;
  durationMs: number;
}

/** One entry of `GET /xenon/api/v1/webhooks/events`: the only source of event names. */
export interface WebhookEventInfo {
  name: string;
  when: string;
  fields: string[];
}

/** The formats the Hub accepts, in its own words. */
export const FORMATS: ReadonlyArray<{ value: string; label: string; help: string }> = [
  { value: 'json', label: 'JSON', help: 'The event and its fields as a JSON body.' },
  { value: 'slack', label: 'Slack', help: 'A message for a Slack incoming webhook.' },
];
export const formatLabel = (format: string): string =>
  FORMATS.find((f) => f.value === format)?.label ?? format;

/** What a webhook is sent: a template, when set, wins over the format. */
export const bodyLabel = (w: Pick<WebhookView, 'format' | 'template'>): string =>
  w.template ? 'Template' : formatLabel(w.format);

export const DELIVERY_STATUSES = ['pending', 'sending', 'delivered', 'failed'] as const;

export const MAX_NAME = 100;
export const MAX_URL = 2048;
export const MAX_TEMPLATE = 8192;

// ───────── Status in words ─────────
export interface StatusView {
  tone: Tone;
  label: string;
  /** A second line saying why, when there is something to say. */
  detail?: string;
}

/** Where a webhook stands: off, turned off by the Hub, resting after failures, failing, or on. */
export function webhookStatus(w: WebhookView, now: number = Date.now()): StatusView {
  if (!w.active) {
    if (w.disabledReason === 'failing') {
      return {
        tone: 'error',
        label: 'Turned off',
        detail: 'by the Hub, after failing for 72 hours',
      };
    }
    return {
      tone: 'off',
      label: 'Off',
      ...(w.disabledReason ? { detail: w.disabledReason } : {}),
    };
  }
  const failures = w.health.consecutiveFailures;
  const paused = w.health.pausedUntil ? new Date(w.health.pausedUntil).getTime() : 0;
  const times = `${failures} ${failures === 1 ? 'failure' : 'failures'} in a row`;
  if (paused > now) return { tone: 'warn', label: 'Resting', detail: times };
  if (failures > 0) return { tone: 'warn', label: 'Failing', detail: times };
  return { tone: 'ok', label: 'On' };
}

const ERROR_WORDS: Record<string, string> = {
  timeout: 'timed out',
  dns: 'name not found',
  connect: 'could not connect',
  tls: 'TLS failed',
  network: 'network error',
  refused_address: 'address not allowed',
  not_an_address: 'not an address',
  bad_url: 'bad URL',
  endpoint_disabled: 'webhook turned off',
};

/** A delivery's error code in words. The Hub stores codes only, never a URL or a body. */
export function errorWords(code: string | null | undefined): string {
  if (!code) return '';
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `HTTP ${http[1]}`;
  return ERROR_WORDS[code] ?? code.replace(/_/g, ' ');
}

export function deliveryStatus(d: Pick<DeliveryView, 'status' | 'attempts'>): StatusView {
  switch (d.status) {
    case 'delivered':
      return { tone: 'ok', label: 'Delivered' };
    case 'failed':
      return { tone: 'error', label: 'Failed' };
    case 'sending':
      return { tone: 'busy', label: 'Sending' };
    case 'pending':
      return d.attempts > 0
        ? { tone: 'warn', label: 'Retrying' }
        : { tone: 'off', label: 'Queued' };
    default:
      return { tone: 'off', label: d.status };
  }
}

/** What came back, for the Response column: the HTTP status, else the error in words. */
export function deliveryResponse(d: Pick<DeliveryView, 'responseStatus' | 'error'>): string {
  if (d.responseStatus == null) return errorWords(d.error);
  // An error that is not just the status again (a delivery given up when its webhook went off).
  const also = d.error && !/^http_\d{3}$/.test(d.error) ? ` · ${errorWords(d.error)}` : '';
  return `HTTP ${d.responseStatus}${also}`;
}

/** The Hub queues only a finished delivery again, and only for a webhook that is on. */
export const canRedeliver = (w: Pick<WebhookView, 'active'>, d: Pick<DeliveryView, 'status'>) =>
  w.active && (d.status === 'delivered' || d.status === 'failed');

/** One line for the result of a test send. */
export function testSummary(name: string, r: WebhookTestResult): { ok: boolean; text: string } {
  const ms = `${Math.round(r.durationMs)} ms`;
  if (r.delivered) {
    return {
      ok: true,
      text: `Test ${r.event} delivered to ${name}: HTTP ${r.status ?? '2xx'} in ${ms}`,
    };
  }
  const why = r.status != null ? `HTTP ${r.status}` : errorWords(r.error) || 'no answer';
  return { ok: false, text: `Test ${r.event} to ${name} was not delivered: ${why} (${ms})` };
}

// ───────── The create and edit form ─────────
export interface WebhookForm {
  name: string;
  /** Empty while editing means "keep the address": the Hub never sends the real one back. */
  url: string;
  format: string;
  template: string;
  events: string[];
}

export const emptyForm = (): WebhookForm => ({
  name: '',
  url: '',
  format: 'json',
  template: '',
  events: [],
});

/** The form for editing `w`. The address starts empty: `w.url` is only `scheme://host/…`. */
export const formOf = (w: WebhookView): WebhookForm => ({
  name: w.name,
  url: '',
  format: w.format,
  template: w.template ?? '',
  events: [...w.events],
});

const isHttpUrl = (value: string): boolean => {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
};

export interface FormProblems {
  name?: string;
  url?: string;
  template?: string;
  events?: string;
}

/** What stops the form from being sent; the Hub checks again, and the address more strictly. */
export function formProblems(form: WebhookForm, mode: 'create' | 'edit'): FormProblems {
  const problems: FormProblems = {};
  const url = form.url.trim();
  if (form.name.trim().length > MAX_NAME) problems.name = `At most ${MAX_NAME} characters`;
  // A new webhook may leave the name to the Hub; an existing one cannot be left without one.
  else if (mode === 'edit' && form.name.trim() === '') problems.name = 'Enter a name';
  if (url === '') {
    if (mode === 'create') problems.url = 'Enter the address events are posted to';
  } else if (url.length > MAX_URL || !isHttpUrl(url)) {
    problems.url = 'Enter an http:// or https:// URL';
  }
  if (form.template.length > MAX_TEMPLATE) {
    problems.template = `At most ${MAX_TEMPLATE} characters`;
  }
  if (form.events.length === 0) problems.events = 'Choose at least one event';
  return problems;
}

export const hasProblems = (p: FormProblems): boolean => Object.keys(p).length > 0;

/** The body of `POST /v1/webhooks`. An empty name is left to the Hub (it uses the host). */
export function createBody(form: WebhookForm): Record<string, unknown> {
  const name = form.name.trim();
  return {
    url: form.url.trim(),
    events: [...form.events],
    format: form.format,
    ...(name ? { name } : {}),
    ...(form.template ? { template: form.template } : {}),
  };
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x));

/**
 * The body of `PATCH /v1/webhooks/:id`: only what changed. The address is sent only when a new
 * one was typed, never the redacted one the Hub showed, which would replace the real address.
 */
export function patchBody(original: WebhookView, form: WebhookForm): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const name = form.name.trim();
  if (name && name !== original.name) body.name = name;
  const url = form.url.trim();
  if (url) body.url = url;
  if (form.format !== original.format) body.format = form.format;
  if (form.template !== (original.template ?? '')) body.template = form.template || null;
  if (!sameSet(form.events, original.events)) body.events = [...form.events];
  return body;
}

/** The names a template for these events can use: `eventType` and every chosen event's fields. */
export function templateFields(events: readonly WebhookEventInfo[], chosen: readonly string[]) {
  const names = new Set<string>(['eventType']);
  for (const e of events) if (chosen.includes(e.name)) for (const f of e.fields) names.add(f);
  return [...names];
}
