/**
 * What each v1 webhook event carries, and the three bodies a webhook can be sent (ADR-0028).
 *
 * The event names and the field names promised for each are the Xenon plugin's, so a receiver
 * written for the plugin keeps working; fields are only ever added. A value that is not known is
 * empty text, never missing.
 */

export type WebhookEvent =
  | 'device_offline'
  | 'device_new'
  | 'device_quarantined'
  | 'session_started'
  | 'session_stopped'
  | 'session_failed'
  | 'healing_event'
  | 'lab_alert'
  | 'selector_health_digest'
  | 'booking_started'
  | 'booking_delayed'
  | 'booking_missed';

interface EventDef {
  when: string;
  /** The names a template can use besides `eventType`; the plugin's first. */
  fields: string[];
  sample: () => Record<string, unknown>;
}

const DEVICE_FIELDS = [
  'udid',
  'name',
  'host',
  'platform',
  'deviceId',
  'osVersion',
  'model',
  'manufacturer',
  'nodeName',
  'reason',
  'time',
];
const SESSION_FIELDS = [
  'sessionId',
  'sessionName',
  'udid',
  'deviceName',
  'platform',
  'osVersion',
  'startTime',
  'buildName',
  'tags',
];
const ENDED_FIELDS = ['status', 'failureReason', 'endTime', 'durationMs'];
const ALERT_FIELDS = [
  'alertId',
  'kind',
  'state',
  'subjectType',
  'subjectId',
  'subjectName',
  'detail',
  'openedAt',
  'resolvedAt',
];
const HEAL_FIELDS = [
  'sessionId',
  'udid',
  'deviceName',
  'platform',
  'command',
  'originalStrategy',
  'originalSelector',
  'healedStrategy',
  'healedSelector',
  'tier',
  'confidence',
  'time',
  'appId',
];
/** A device booking (XEN-132); `bookedBy` is the booker's name, else their id. */
export const BOOKING_FIELDS = [
  'bookingId',
  'udid',
  'deviceName',
  'platform',
  'bookedBy',
  'startsAt',
  'endsAt',
  'state',
  'reason',
];
/** The plugin's digest payload; each hotspot is `GET /healing/hotspots`' row. */
const DIGEST_FIELDS = ['windowDays', 'totalHeals', 'distinctSelectors', 'hotspots'];

const sampleDevice = () => ({
  udid: 'test-device-udid',
  name: 'Test Device',
  host: 'mac-lab-1',
  platform: 'android',
  deviceId: 'test-device-id',
  osVersion: '15',
  model: 'Pixel 9',
  manufacturer: 'Google',
  nodeName: 'mac-lab-1',
  reason: '',
  time: new Date().toISOString(),
});

const sampleBooking = (state: string, reason: string) => {
  const start = new Date(Date.now() - 60_000);
  return {
    bookingId: 'test-booking-id',
    udid: 'test-device-udid',
    deviceName: 'Test Device',
    platform: 'android',
    bookedBy: 'Alice',
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 3_600_000).toISOString(),
    state,
    reason,
  };
};

const sampleSession = (ended: boolean, failed: boolean) => {
  const start = new Date(Date.now() - 150_000);
  const end = new Date();
  return {
    sessionId: 'test-session-id',
    sessionName: 'Checkout flow',
    udid: 'test-device-udid',
    deviceName: 'Test Device',
    platform: 'android',
    osVersion: '15',
    startTime: start.toISOString(),
    buildName: 'nightly-42',
    tags: ['smoke'],
    ...(ended && {
      status: failed ? 'failed' : 'success',
      failureReason: failed ? 'Test message: element not found' : '',
      endTime: end.toISOString(),
      durationMs: end.getTime() - start.getTime(),
    }),
  };
};

export const WEBHOOK_EVENTS: Record<WebhookEvent, EventDef> = {
  device_offline: {
    when: 'A device stops being reachable: unplugged, or its Node went away.',
    fields: DEVICE_FIELDS,
    sample: sampleDevice,
  },
  device_new: {
    when: 'A device becomes reachable: plugged in, or its Node came back.',
    fields: DEVICE_FIELDS,
    sample: sampleDevice,
  },
  device_quarantined: {
    when: 'A device is quarantined: failed grants or a failed cleanup. `reason` says why.',
    fields: DEVICE_FIELDS,
    sample: () => ({ ...sampleDevice(), reason: 'cleanup failed' }),
  },
  session_started: {
    when: 'A session gets a device, once per session.',
    fields: SESSION_FIELDS,
    sample: () => sampleSession(false, false),
  },
  session_stopped: {
    when: 'A session ends, however it ends, once per session. `status` is success or failed.',
    fields: [...SESSION_FIELDS, ...ENDED_FIELDS],
    sample: () => sampleSession(true, false),
  },
  session_failed: {
    when: 'A session ends as failed, once per session, together with session_stopped.',
    fields: [...SESSION_FIELDS, ...ENDED_FIELDS],
    sample: () => sampleSession(true, true),
  },
  lab_alert: {
    when: 'A lab alert opens or resolves (docs/adr/0033): a Node offline, a device offline or the queue stalled. `state` is open or resolved.',
    fields: ALERT_FIELDS,
    sample: () => ({
      alertId: 'test-alert-id',
      kind: 'node_offline',
      state: 'open',
      subjectType: 'node',
      subjectId: 'test-node-id',
      subjectName: 'mac-lab-1',
      detail: 'no heartbeat since 2026-11-27T09:00:00.000Z',
      openedAt: new Date().toISOString(),
      resolvedAt: '',
    }),
  },
  healing_event: {
    when:
      'A find on /wd/hub was answered by self-healing (docs/adr/0031, 0047), once per heal. ' +
      '`tier` is Fuzzy XML, OCR, Visual AI or LLM; `healedStrategy` is xpath, or xenon:visual ' +
      'for a place on the screen with no element under it.',
    fields: HEAL_FIELDS,
    sample: () => ({
      sessionId: 'test-session-id',
      udid: 'test-device-udid',
      deviceName: 'Test Device',
      platform: 'android',
      command: 'findElement',
      originalStrategy: 'id',
      originalSelector: 'com.example:id/login',
      healedStrategy: 'xpath',
      healedSelector: '//android.widget.Button[@resource-id="com.example:id/sign_in"]',
      tier: 'Fuzzy XML',
      confidence: 0.86,
      time: new Date().toISOString(),
      appId: 'com.example',
    }),
  },
  selector_health_digest: {
    when:
      'Someone sends the Selector Health digest (POST /healing/digest/send, docs/adr/0031). ' +
      '`hotspots` lists the most healed selectors still to fix, each with `healCount`, ' +
      '`originalSelector` and, when there is one, `suggestedRewrite`; a template reaches into ' +
      'it with `{{hotspots.0.originalSelector}}`.',
    fields: DIGEST_FIELDS,
    sample: () => {
      const now = new Date().toISOString();
      return {
        windowDays: 7,
        totalHeals: 12,
        distinctSelectors: 3,
        hotspots: [
          {
            appId: 'com.example',
            originalStrategy: 'id',
            originalSelector: 'com.example:id/login',
            healCount: 7,
            sessionCount: 4,
            topTier: 'Fuzzy XML',
            suggestedRewrite: '//android.widget.Button[@resource-id="com.example:id/sign_in"]',
            suggestedStrategy: 'xpath',
            suggestedRewriteShare: 1,
            averageConfidence: 0.86,
            firstHealedAt: now,
            lastHealedAt: now,
            state: null,
          },
        ],
      };
    },
  },
  booking_started: {
    when: 'A booked slot starts (XEN-132): the device is now reserved for the booker until the slot ends.',
    fields: BOOKING_FIELDS,
    sample: () => sampleBooking('active', ''),
  },
  booking_delayed: {
    when:
      'A booked slot could not start on time, and again whenever the reason changes. `reason` is ' +
      'in_use, offline, maintenance, quarantined, team_limit or not_allowed.',
    fields: BOOKING_FIELDS,
    sample: () => sampleBooking('delayed', 'in_use'),
  },
  booking_missed: {
    when:
      'A booked slot ended without ever starting. `reason` is the last delay reason, empty when ' +
      'there was none.',
    fields: BOOKING_FIELDS,
    sample: () => sampleBooking('missed', 'offline'),
  },
};

export const EVENT_NAMES = Object.keys(WEBHOOK_EVENTS) as WebhookEvent[];

export const isWebhookEvent = (value: unknown): value is WebhookEvent =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(WEBHOOK_EVENTS, value);

// ── Templates: ported from the plugin's `renderTemplate`, so its templates read the same ──

function lookup(data: unknown, path: string): unknown {
  let value: any = data;
  for (const key of path.trim().split('.')) {
    value = value === null || value === undefined ? undefined : value[key];
  }
  return value;
}

const asText = (value: unknown) =>
  typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);

/** `{{name}}` filled in from `data` as text; a name `data` doesn't have stays as written. */
function fill(text: string, data: unknown): string {
  return text.replace(/\{\{([^}]+)\}\}/g, (match, path) => {
    const value = lookup(data, path);
    return value === undefined ? match : asText(value);
  });
}

function fillStrings(node: unknown, data: unknown): unknown {
  if (typeof node === 'string') return fill(node, data);
  if (Array.isArray(node)) return node.map((item) => fillStrings(item, data));
  if (node && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [key, fillStrings(value, data)]),
    );
  }
  return node;
}

/**
 * The body a custom template sends. A template that is JSON as written is filled in string by
 * string, so a value with a quote or a line break cannot break it. Any other template is filled
 * in as text, then sent as JSON if the result parses, and as `{ "text": "<result>" }` if not.
 */
export function renderTemplate(template: string, data: Record<string, unknown>): unknown {
  let written: unknown;
  try {
    written = JSON.parse(template);
  } catch {
    written = undefined;
  }
  if (written !== null && typeof written === 'object') return fillStrings(written, data);
  const text = fill(template, data);
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

// ── Slack ──

/** Color goes with a word in the text, never alone (docs/spec/design-system.md). */
const RED = '#d92d20';
const GREEN = '#16a34a';
const GREY = '#6b7280';

const str = (value: unknown) => (value === undefined || value === null ? '' : String(value));

/**
 * Selector text as Slack shows it: `&`, `<` and `>` escaped as Slack asks (else `<...>` is read as
 * a link or mention), and a backtick, which would end the code span it sits in, replaced by `ˋ`.
 */
export const slackCode = (value: unknown) =>
  str(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, '\u02cb');

/** A Slack incoming-webhook message: one attachment, headline first, every field listed. */
export function slackMessage(event: string, payload: Record<string, unknown>): unknown {
  const device = str(payload.deviceName) || str(payload.name) || str(payload.udid);
  const session = str(payload.sessionName) || str(payload.sessionId);
  let text: string;
  let color = GREY;
  switch (event) {
    case 'device_offline':
      text = `*Device offline*: ${device} (${str(payload.udid)}) on ${str(payload.host)}`;
      color = RED;
      break;
    case 'device_new':
      text = `*Device connected*: ${device} (${str(payload.udid)}) on ${str(payload.host)}`;
      color = GREEN;
      break;
    case 'device_quarantined':
      text =
        `*Device quarantined*: ${device} (${str(payload.udid)})` +
        (payload.reason ? `\nReason: ${str(payload.reason)}` : '');
      color = RED;
      break;
    case 'session_started':
      text = `*Session started*: ${session}\nDevice: ${device} (${str(payload.udid)})`;
      break;
    case 'session_failed':
      text =
        `*Session failed*: ${session}\nReason: ${str(payload.failureReason) || 'none recorded'}` +
        `\nDevice: ${device} (${str(payload.udid)})`;
      color = RED;
      break;
    case 'session_stopped': {
      const failed = payload.status === 'failed';
      text =
        `*Session ${failed ? 'failed' : 'passed'}*: ${session}` +
        (payload.failureReason ? `\nReason: ${str(payload.failureReason)}` : '') +
        `\nDevice: ${device} (${str(payload.udid)})`;
      color = failed ? RED : GREEN;
      break;
    }
    case 'lab_alert': {
      const what = str(payload.kind).replace(/_/g, ' ');
      const open = payload.state === 'open';
      text =
        `*Lab alert ${open ? 'opened' : 'resolved'}*: ${what}` +
        (payload.subjectName ? ` (${str(payload.subjectName)})` : '') +
        (payload.detail ? `\n${str(payload.detail)}` : '');
      color = open ? RED : GREEN;
      break;
    }
    case 'healing_event':
      text =
        `*Locator healed*: ${slackCode(payload.originalStrategy)} ` +
        `${slackCode(payload.originalSelector)}` +
        `\nUsed: ${slackCode(payload.healedSelector)}\nDevice: ${device} (${str(payload.udid)})`;
      break;
    case 'selector_health_digest':
      return slackDigest(payload);
    default:
      text = `*${event}*`;
  }
  return {
    text: text.split('\n')[0].replace(/\*/g, ''),
    attachments: [
      {
        color,
        text,
        fields: Object.entries(payload).map(([title, value]) => ({
          title,
          value: asText(value ?? ''),
          short: true,
        })),
        footer: 'Xenon',
        ts: Math.floor(Date.now() / 1000),
      },
    ],
  };
}

/**
 * The digest as the plugin renders it: a headline, then the five most healed selectors with their
 * suggested rewrite, instead of every field (`hotspots` would be one JSON blob).
 */
function slackDigest(payload: Record<string, unknown>): unknown {
  const hotspots = Array.isArray(payload.hotspots) ? (payload.hotspots as any[]) : [];
  const lines = hotspots
    .slice(0, 5)
    .map(
      (h, i) =>
        `${i + 1}. *${str(h?.healCount)} heals*: \`${slackCode(h?.originalSelector)}\`` +
        (h?.suggestedRewrite ? `\n   Rewrite: \`${slackCode(h.suggestedRewrite)}\`` : ''),
    );
  const headline =
    `Selector Health digest, last ${str(payload.windowDays) || '7'} days: ` +
    `${str(payload.totalHeals) || '0'} heals across ${str(payload.distinctSelectors) || '0'} selectors`;
  return {
    text: headline,
    attachments: [
      {
        color: hotspots.length ? RED : GREEN,
        text: hotspots.length
          ? `*To fix*\n${lines.join('\n')}`
          : '*Nothing to fix*: no selector healed often enough to list.',
        footer: 'Xenon · Selector Health',
        ts: Math.floor(Date.now() / 1000),
      },
    ],
  };
}

export interface BodyInput {
  format: string;
  template: string | null;
  event: string;
  eventId: string;
  occurredAt: Date;
  payload: Record<string, unknown>;
}

/**
 * The JSON body of one delivery. A template wins over the format, as in the plugin; the JSON
 * format is the plugin's `{ event, payload }` with the event's id and time added.
 */
export function bodyOf(input: BodyInput): unknown {
  if (input.template)
    return renderTemplate(input.template, { eventType: input.event, ...input.payload });
  if (input.format === 'slack') return slackMessage(input.event, input.payload);
  return {
    event: input.event,
    payload: input.payload,
    id: input.eventId,
    occurredAt: input.occurredAt.toISOString(),
  };
}
