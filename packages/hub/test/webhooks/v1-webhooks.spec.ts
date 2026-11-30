import { expect } from 'chai';
import { createHmac } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { bodyOf, renderTemplate, slackMessage, WEBHOOK_EVENTS } from '../../src/webhooks/v1/events';
import { postOnce, refusedAddress, signatureOf, urlProblem } from '../../src/webhooks/v1/outbound';
import { endpointPauseMs, retryDelayMs } from '../../src/webhooks/v1/WebhookWorker';
import { redactUrl } from '../../src/webhooks/v1/WebhookEndpointService';

describe('v1 webhook bodies', () => {
  it('fills a JSON template string by string, so a quote in a value cannot break it', () => {
    const body = renderTemplate('{"text": "{{eventType}}: {{failureReason}}", "n": "{{tags}}"}', {
      eventType: 'session_failed',
      failureReason: 'said "no"\nthen left',
      tags: ['smoke'],
    });
    expect(body).to.deep.equal({
      text: 'session_failed: said "no"\nthen left',
      n: '["smoke"]',
    });
  });

  it('fills other templates as text, sending JSON when it parses and { text } when not', () => {
    expect(renderTemplate('{"ms": {{durationMs}}}', { durationMs: 1500 })).to.deep.equal({
      ms: 1500,
    });
    expect(renderTemplate('{{sessionName}} failed', { sessionName: 'Checkout' })).to.deep.equal({
      text: 'Checkout failed',
    });
    // A name the event does not have stays as written, so a typo shows in the message.
    expect(renderTemplate('{{sesionName}}', { sessionName: 'x' })).to.deep.equal({
      text: '{{sesionName}}',
    });
    expect(renderTemplate('{{tags.0}}', { tags: ['a', 'b'] })).to.deep.equal({ text: 'a' });
  });

  it("sends the plugin's { event, payload } with the event id and time added", () => {
    const at = new Date('2026-11-26T10:00:00.000Z');
    const payload = WEBHOOK_EVENTS.session_failed.sample();
    expect(
      bodyOf({
        format: 'json',
        template: null,
        event: 'session_failed',
        eventId: 'e1',
        occurredAt: at,
        payload,
      }),
    ).to.deep.equal({ event: 'session_failed', payload, id: 'e1', occurredAt: at.toISOString() });
    // A template wins over the format.
    expect(
      bodyOf({
        format: 'slack',
        template: '{{sessionId}}',
        event: 'session_failed',
        eventId: 'e1',
        occurredAt: at,
        payload,
      }),
    ).to.deep.equal({ text: 'test-session-id' });
  });

  it("writes the plugin's field names for every event, and empty text for what is not known", () => {
    for (const [name, def] of Object.entries(WEBHOOK_EVENTS)) {
      const sample = def.sample();
      for (const field of def.fields) expect(sample, `${name}.${field}`).to.have.property(field);
    }
    expect(WEBHOOK_EVENTS.session_failed.fields).to.include.members([
      'sessionId',
      'sessionName',
      'failureReason',
      'udid',
      'deviceName',
      'platform',
      'osVersion',
      'startTime',
      'endTime',
    ]);
    expect(WEBHOOK_EVENTS.device_offline.fields).to.include.members([
      'udid',
      'name',
      'host',
      'platform',
    ]);
  });

  it('says in words what a Slack color means', () => {
    const failed: any = slackMessage('session_stopped', {
      ...WEBHOOK_EVENTS.session_failed.sample(),
    });
    expect(failed.text).to.equal('Session failed: Checkout flow');
    expect(failed.attachments[0].text).to.contain('Reason: Test message');
    const passed: any = slackMessage('session_stopped', WEBHOOK_EVENTS.session_stopped.sample());
    expect(passed.text).to.equal('Session passed: Checkout flow');
    expect(passed.attachments[0].color).to.not.equal(failed.attachments[0].color);
  });

  it("sends the plugin's digest fields, and a template reaches into its hotspots", () => {
    expect(WEBHOOK_EVENTS.selector_health_digest.fields).to.deep.equal([
      'windowDays',
      'totalHeals',
      'distinctSelectors',
      'hotspots',
    ]);
    const sample = WEBHOOK_EVENTS.selector_health_digest.sample() as any;
    expect(sample.hotspots[0]).to.include.keys(
      'originalStrategy',
      'originalSelector',
      'healCount',
      'sessionCount',
      'topTier',
      'suggestedRewrite',
      'suggestedStrategy',
      'suggestedRewriteShare',
      'averageConfidence',
      'firstHealedAt',
      'lastHealedAt',
      'state',
    );
    expect(
      renderTemplate('Fix {{hotspots.0.originalSelector}} ({{hotspots.0.healCount}})', sample),
    ).to.deep.equal({ text: 'Fix com.example:id/login (7)' });
  });

  it('escapes selector text in Slack messages, so it cannot open a link or end a code span', () => {
    const selector = '//a[@text="<!channel> & `x`"]';
    const heal: any = slackMessage('healing_event', {
      ...WEBHOOK_EVENTS.healing_event.sample(),
      originalSelector: selector,
      healedSelector: '<https://evil.example|click>',
    });
    const text: string = heal.attachments[0].text;
    expect(text).to.contain('//a[@text="&lt;!channel&gt; &amp; \u02cbx\u02cb"]');
    expect(text).to.contain('&lt;https://evil.example|click&gt;');
    expect(text).to.not.contain('<!channel>');
    const digest: any = slackMessage('selector_health_digest', {
      windowDays: 7,
      totalHeals: 1,
      distinctSelectors: 1,
      hotspots: [{ healCount: 1, originalSelector: selector, suggestedRewrite: '`<b>`' }],
    });
    const lines: string = digest.attachments[0].text;
    // Only the code-span backticks the message itself writes are left.
    expect(lines.match(/`/g)).to.have.length(4);
    expect(lines).to.contain('&lt;!channel&gt;');
    expect(lines).to.contain('\u02cb&lt;b&gt;\u02cb');
  });

  it('writes the digest to Slack as a list of selectors to fix, not a dump of fields', () => {
    const sample = WEBHOOK_EVENTS.selector_health_digest.sample();
    const message: any = slackMessage('selector_health_digest', sample);
    expect(message.text).to.equal(
      'Selector Health digest, last 7 days: 12 heals across 3 selectors',
    );
    const [attachment] = message.attachments;
    expect(attachment.text).to.contain('To fix');
    expect(attachment.text).to.contain('7 heals*: `com.example:id/login`');
    expect(attachment.text).to.contain('Rewrite: `//android.widget.Button');
    expect(attachment).to.not.have.property('fields');
    const clean: any = slackMessage('selector_health_digest', { ...sample, hotspots: [] });
    expect(clean.attachments[0].text).to.contain('Nothing to fix');
    expect(clean.attachments[0].color).to.not.equal(attachment.color);
    // A digest body with a format of json is the plugin's { event, payload }.
    const body: any = bodyOf({
      format: 'json',
      template: null,
      event: 'selector_health_digest',
      eventId: 'e1',
      occurredAt: new Date(0),
      payload: sample,
    });
    expect(body).to.include({ event: 'selector_health_digest', id: 'e1' });
    expect(body.payload.hotspots).to.have.length(1);
  });
});

describe('v1 webhook addresses', () => {
  it('always refuses cloud metadata, link-local, unspecified and multicast addresses', () => {
    for (const ip of [
      '169.254.169.254',
      '0.0.0.0',
      '224.0.0.1',
      'fe80::1',
      '::',
      'fd00:ec2::254',
      '100.100.100.200',
    ]) {
      expect(refusedAddress(ip, true), ip).to.equal('refused_address');
    }
  });

  it("refuses the Hub's own machine and private networks unless allowed", () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.10',
      '::1',
      'fd12::1',
      '100.64.0.1',
    ]) {
      expect(refusedAddress(ip, false), ip).to.equal('refused_address');
      expect(refusedAddress(ip, true), ip).to.equal(null);
    }
    expect(refusedAddress('93.184.216.34', false)).to.equal(null);
  });

  it('checks an IPv4 address written as IPv6 as the IPv4 address it is', () => {
    expect(refusedAddress('::ffff:127.0.0.1', false)).to.equal('refused_address');
    expect(refusedAddress('::ffff:169.254.169.254', true)).to.equal('refused_address');
    expect(refusedAddress('::ffff:7f00:1', true)).to.equal('refused_address');
  });

  it('refuses a URL that is not http(s) or points at a refused address literal', () => {
    expect(urlProblem('ftp://example.com', false)).to.match(/http/);
    expect(urlProblem('not a url', false)).to.match(/URL/);
    expect(urlProblem('http://127.0.0.1:9/x', false)).to.match(/private/);
    expect(urlProblem('http://[::1]/x', false)).to.match(/private/);
    expect(urlProblem('http://169.254.169.254/latest', true)).to.match(/no webhook/);
    // A name is checked when it is resolved, at delivery.
    expect(urlProblem('https://hooks.slack.com/services/T/B/x', false)).to.equal(null);
  });

  it('shows only the scheme and host of a URL', () => {
    expect(redactUrl('https://user:pw@hooks.slack.com/services/T0/B0/secret?x=1')).to.equal(
      'https://hooks.slack.com/…',
    );
  });
});

describe('v1 webhook retries', () => {
  it('backs off a delivery from 30 s to at most an hour, with jitter', () => {
    expect(retryDelayMs(1, () => 0.5)).to.equal(30_000);
    expect(retryDelayMs(3, () => 0.5)).to.equal(120_000);
    expect(retryDelayMs(30, () => 0.5)).to.equal(3_600_000);
    expect(retryDelayMs(1, () => 0)).to.equal(24_000);
    expect(retryDelayMs(1, () => 1)).to.equal(36_000);
  });

  it('rests an endpoint only after three failures in a row, at most 15 minutes', () => {
    expect(endpointPauseMs(2)).to.equal(null);
    expect(endpointPauseMs(3)).to.equal(30_000);
    expect(endpointPauseMs(4)).to.equal(60_000);
    expect(endpointPauseMs(40)).to.equal(900_000);
  });
});

describe('v1 webhook POST', () => {
  type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;
  const servers: http.Server[] = [];
  async function serve(handler: Handler): Promise<{ url: string; hits: () => number }> {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits++;
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => handler(req, res, body));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`,
      hits: () => hits,
    };
  }
  after(async () => {
    for (const s of servers) {
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(resolve));
    }
  });

  it('signs the exact bytes it sends, so the receiver can check them', async () => {
    let seen: { body: string; sig: string } | null = null;
    const target = await serve((req, res, body) => {
      seen = { body, sig: String(req.headers['x-xenon-signature']) };
      res.end('ok');
    });
    const body = JSON.stringify({ event: 'x', payload: { a: 'é' } });
    const sig = signatureOf('whsec_test', 1_700_000_000, body);
    const result = await postOnce(
      {
        url: target.url,
        body,
        headers: { 'Content-Type': 'application/json', 'X-Xenon-Signature': sig },
      },
      { allowPrivate: true },
    );
    expect(result).to.include({ ok: true, status: 200, error: null });
    const [t, v1] = seen!.sig.split(',').map((p) => p.split('=')[1]);
    const expected = createHmac('sha256', 'whsec_test').update(`${t}.${seen!.body}`).digest('hex');
    expect(v1).to.equal(expected);
    expect(seen!.body).to.equal(body);
  });

  it("refuses the Hub's own machine by address and by name, sending nothing", async () => {
    const target = await serve((_req, res) => res.end('ok'));
    const byAddress = await postOnce(
      { url: target.url, body: '{}', headers: {} },
      { allowPrivate: false },
    );
    expect(byAddress).to.include({ ok: false, error: 'refused_address', retryable: false });
    const byName = await postOnce(
      { url: target.url.replace('127.0.0.1', 'localhost'), body: '{}', headers: {} },
      { allowPrivate: false },
    );
    expect(byName).to.include({ ok: false, error: 'refused_address', retryable: false });
    expect(target.hits()).to.equal(0);
  });

  it('never follows a redirect', async () => {
    const inner = await serve((_req, res) => res.end('ok'));
    const outer = await serve((_req, res) => {
      res.writeHead(302, { Location: inner.url });
      res.end();
    });
    const result = await postOnce(
      { url: outer.url, body: '{}', headers: {} },
      { allowPrivate: true },
    );
    expect(result).to.include({ ok: false, status: 302, error: 'http_302', retryable: false });
    expect(inner.hits()).to.equal(0);
  });

  it('retries a server error and a timeout, not a client error', async () => {
    const failing = await serve((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    expect(
      await postOnce({ url: failing.url, body: '{}', headers: {} }, { allowPrivate: true }),
    ).to.include({
      error: 'http_503',
      retryable: true,
    });
    const gone = await serve((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    expect(
      await postOnce({ url: gone.url, body: '{}', headers: {} }, { allowPrivate: true }),
    ).to.include({
      error: 'http_404',
      retryable: false,
    });
    const busy = await serve((_req, res) => {
      res.statusCode = 429;
      res.end();
    });
    expect(
      await postOnce({ url: busy.url, body: '{}', headers: {} }, { allowPrivate: true }),
    ).to.include({
      retryable: true,
    });
    const silent = await serve(() => undefined);
    const slow = await postOnce(
      { url: silent.url, body: '{}', headers: {} },
      { allowPrivate: true, timeoutMs: 200 },
    );
    expect(slow).to.include({ ok: false, error: 'timeout', retryable: true });
    expect(slow.durationMs).to.be.lessThan(2_000);
  });

  it('stops reading a long answer instead of buffering it', async () => {
    const chatty = await serve((_req, res) => {
      res.write(Buffer.alloc(200_000, 'x'));
      res.end();
    });
    const result = await postOnce(
      { url: chatty.url, body: '{}', headers: {} },
      { allowPrivate: true, maxResponseBytes: 1024 },
    );
    expect(result).to.include({ ok: true, status: 200 });
  });

  it('ends at once when aborted', async () => {
    const silent = await serve(() => undefined);
    const controller = new AbortController();
    const pending = postOnce(
      { url: silent.url, body: '{}', headers: {} },
      { allowPrivate: true, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    expect(result.ok).to.equal(false);
    expect(result.durationMs).to.be.lessThan(2_000);
  });
});
