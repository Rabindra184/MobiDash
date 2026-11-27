import { expect } from 'chai';
import { EVENT_NAMES } from '../../src/webhooks/v1/events';
import { failureText } from '../../web/src/auth';
import {
  DELIVERY_STATUSES,
  FORMATS,
  bodyLabel,
  canRedeliver,
  createBody,
  deliveryResponse,
  deliveryStatus,
  emptyForm,
  errorWords,
  formOf,
  formProblems,
  hasProblems,
  patchBody,
  templateFields,
  testSummary,
  webhookStatus,
  type WebhookView,
} from '../../web/src/webhookModel';

const NOW = Date.parse('2026-11-27T10:00:00Z');

const hook = (over: Partial<WebhookView> = {}): WebhookView => ({
  id: 'wh_1',
  name: 'CI',
  url: 'https://ci.example.com/…',
  events: ['session_failed', 'device_offline'],
  format: 'json',
  template: null,
  active: true,
  disabledReason: null,
  createdAt: '2026-11-26T10:00:00.000Z',
  updatedAt: '2026-11-26T10:00:00.000Z',
  health: {
    consecutiveFailures: 0,
    failingSince: null,
    pausedUntil: null,
    lastSuccessAt: null,
    lastFailureAt: null,
  },
  backlog: { waiting: 0, full: false },
  ...over,
});

const health = (over: Partial<WebhookView['health']>) => ({ ...hook().health, ...over });

describe('dashboard webhooks (web/src/webhookModel)', () => {
  describe('patchBody', () => {
    it('sends nothing when nothing changed, and never the redacted address', () => {
      const w = hook();
      expect(patchBody(w, formOf(w))).to.deep.equal({});
      expect(formOf(w).url).to.equal('');
    });

    it('sends the address only when a new one was typed', () => {
      const w = hook();
      expect(
        patchBody(w, { ...formOf(w), url: ' https://new.example.com/hook?k=1 ' }),
      ).to.deep.equal({ url: 'https://new.example.com/hook?k=1' });
    });

    it('sends only the fields that changed', () => {
      const w = hook({ template: '{"a":"{{udid}}"}' });
      expect(patchBody(w, { ...formOf(w), name: 'CI 2', format: 'slack' })).to.deep.equal({
        name: 'CI 2',
        format: 'slack',
      });
      expect(patchBody(w, { ...formOf(w), template: '' })).to.deep.equal({ template: null });
      expect(patchBody(w, { ...formOf(w), events: ['device_offline'] })).to.deep.equal({
        events: ['device_offline'],
      });
    });

    it('treats the same events in another order as unchanged, and keeps the name if cleared', () => {
      const w = hook();
      const form = { ...formOf(w), name: '  ', events: ['device_offline', 'session_failed'] };
      expect(patchBody(w, form)).to.deep.equal({});
    });
  });

  describe('createBody and formProblems', () => {
    it('leaves an empty name and template to the Hub', () => {
      const form = { ...emptyForm(), url: ' https://a.example/x ', events: ['lab_alert'] };
      expect(createBody(form)).to.deep.equal({
        url: 'https://a.example/x',
        events: ['lab_alert'],
        format: 'json',
      });
    });

    it('needs an address and an event to create, but no address to edit', () => {
      expect(formProblems(emptyForm(), 'create')).to.have.keys(['url', 'events']);
      const edit = formProblems({ ...emptyForm(), name: 'CI', events: ['lab_alert'] }, 'edit');
      expect(hasProblems(edit)).to.equal(false);
    });

    it('lets the Hub name a new webhook, but not an existing one go without a name', () => {
      const form = { ...emptyForm(), url: 'https://a.example/x', events: ['lab_alert'] };
      expect(formProblems(form, 'create')).to.deep.equal({});
      expect(formProblems(form, 'edit')).to.deep.equal({ name: 'Enter a name' });
    });

    it('refuses an address that is not http(s)', () => {
      for (const url of ['ftp://a.example', 'hooks.slack.com/x', 'javascript:alert(1)']) {
        const p = formProblems({ ...emptyForm(), url, events: ['lab_alert'] }, 'edit');
        expect(p.url, url).to.be.a('string');
      }
    });
  });

  describe('webhookStatus', () => {
    it('says On, Off, and Turned off when the Hub gave up on it', () => {
      expect(webhookStatus(hook(), NOW)).to.deep.equal({ tone: 'ok', label: 'On' });
      expect(webhookStatus(hook({ active: false }), NOW)).to.deep.equal({
        tone: 'off',
        label: 'Off',
      });
      const off = webhookStatus(hook({ active: false, disabledReason: 'failing' }), NOW);
      expect(off.tone).to.equal('error');
      expect(off.label).to.equal('Turned off');
    });

    it('says Resting while paused and Failing once the pause is over', () => {
      const resting = hook({
        health: health({ consecutiveFailures: 3, pausedUntil: '2026-11-27T10:00:30Z' }),
      });
      expect(webhookStatus(resting, NOW)).to.deep.equal({
        tone: 'warn',
        label: 'Resting',
        detail: '3 failures in a row',
      });
      expect(webhookStatus(resting, NOW + 60_000).label).to.equal('Failing');
      const once = hook({ health: health({ consecutiveFailures: 1 }) });
      expect(webhookStatus(once, NOW).detail).to.equal('1 failure in a row');
    });
  });

  describe('deliveries', () => {
    it('names each status the Hub filters by', () => {
      const labels = DELIVERY_STATUSES.map(
        (status) => deliveryStatus({ status, attempts: 0 }).label,
      );
      expect(labels).to.deep.equal(['Queued', 'Sending', 'Delivered', 'Failed']);
      expect(deliveryStatus({ status: 'pending', attempts: 2 }).label).to.equal('Retrying');
    });

    it('shows the HTTP status, else the error code in words', () => {
      expect(deliveryResponse({ responseStatus: 503, error: 'http_503' })).to.equal('HTTP 503');
      expect(deliveryResponse({ responseStatus: null, error: 'timeout' })).to.equal('timed out');
      expect(deliveryResponse({ responseStatus: 500, error: 'endpoint_disabled' })).to.equal(
        'HTTP 500 · webhook turned off',
      );
      expect(deliveryResponse({ responseStatus: null, error: null })).to.equal('');
      expect(errorWords('http_404')).to.equal('HTTP 404');
      expect(errorWords('endpoint_disabled')).to.equal('webhook turned off');
      expect(errorWords('some_new_code')).to.equal('some new code');
    });

    it('offers Send again only for a finished delivery of a webhook that is on', () => {
      expect(canRedeliver(hook(), { status: 'failed' })).to.equal(true);
      expect(canRedeliver(hook(), { status: 'delivered' })).to.equal(true);
      expect(canRedeliver(hook(), { status: 'pending' })).to.equal(false);
      expect(canRedeliver(hook({ active: false }), { status: 'failed' })).to.equal(false);
    });
  });

  it('reads `delivered`, not the 200, for a test send', () => {
    const base = { event: 'session_failed', durationMs: 41.6 };
    expect(testSummary('CI', { ...base, delivered: true, status: 204, error: null })).to.deep.equal(
      {
        ok: true,
        text: 'Test session_failed delivered to CI: HTTP 204 in 42 ms',
      },
    );
    const refused = testSummary('CI', {
      ...base,
      delivered: false,
      status: null,
      error: 'refused_address',
    });
    expect(refused.ok).to.equal(false);
    expect(refused.text).to.contain('address not allowed');
    const failed = testSummary('CI', { ...base, delivered: false, status: 500, error: 'http_500' });
    expect(failed.text).to.contain('HTTP 500');
  });

  it('says Template when a template replaces the format', () => {
    expect(bodyLabel(hook())).to.equal('JSON');
    expect(bodyLabel(hook({ format: 'slack' }))).to.equal('Slack');
    expect(bodyLabel(hook({ format: 'slack', template: '{{udid}}' }))).to.equal('Template');
  });

  it('lists the fields a template can use for the chosen events only', () => {
    const events = [
      { name: 'device_offline', when: '', fields: ['udid', 'name'] },
      { name: 'lab_alert', when: '', fields: ['alertId', 'kind'] },
    ];
    expect(templateFields(events, ['lab_alert'])).to.deep.equal(['eventType', 'alertId', 'kind']);
    expect(templateFields(events, [])).to.deep.equal(['eventType']);
  });

  it('offers the formats the Hub accepts and invents no event name', async () => {
    expect(FORMATS.map((f) => f.value)).to.deep.equal(['json', 'slack']);
    // The screen takes event names from GET /v1/webhooks/events; the model holds none.
    const fs = await import('fs');
    const path = await import('path');
    const dir = path.resolve(__dirname, '../../web/src');
    const source = ['webhookModel.ts', 'adminApi.ts', 'screens/Webhooks.tsx']
      .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
      .join('\n');
    for (const name of EVENT_NAMES) expect(source, name).to.not.contain(`'${name}'`);
  });
});

describe('dashboard failure text (web/src/auth)', () => {
  it('shows the sentence of a webhook error, not its code', () => {
    const raw = JSON.stringify({ error: 'invalid_url', message: 'url must not be private' });
    expect(failureText(400, 'Bad Request', raw)).to.equal('url must not be private');
  });

  it('falls back to `error`, then the status text', () => {
    expect(
      failureText(409, 'Conflict', '{"error":"Enrollment token is already used or revoked"}'),
    ).to.equal('Enrollment token is already used or revoked');
    expect(failureText(502, 'Bad Gateway', '')).to.equal('Bad Gateway');
  });
});
