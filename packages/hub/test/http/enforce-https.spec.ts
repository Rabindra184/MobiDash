import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import net from 'net';
import request from 'supertest';
import {
  HTTPS_EXCLUDE,
  PUBLIC_HTTPS_SETTING,
  ProxyWatch,
  enforceHttps,
  hstsHeader,
  safeTarget,
} from '../../src/http/enforceHttps';
import { cookieIsSecure, cookieOptions } from '../../src/routers/auth.router';
import { LabService } from '../../src/lab/LabService';

const PUBLIC = 'https://hub.example.com';
const EXCLUDE = HTTPS_EXCLUDE;

/**
 * A Hub-like app. By default its proxy has already been seen to send X-Forwarded-Proto (the state
 * a working deployment is in after its first proxied request); `primed: false` starts fresh.
 */
function appWith(opts: {
  publicUrl?: string | null;
  trustProxy?: boolean;
  warns?: string[];
  primed?: boolean;
}) {
  const app = express();
  const trustProxy = opts.trustProxy ?? true;
  const watch = new ProxyWatch(trustProxy);
  if (opts.primed !== false) watch.observe({ headers: { 'x-forwarded-proto': 'https' } } as any);
  app.set('trust proxy', trustProxy ? 1 : false);
  const publicUrl = opts.publicUrl === undefined ? PUBLIC : opts.publicUrl;
  if (publicUrl?.startsWith('https')) app.set(PUBLIC_HTTPS_SETTING, true);
  const handled: string[] = [];
  app.use(
    enforceHttps({
      publicUrl,
      trustProxy,
      exclude: EXCLUDE,
      watch,
      warn: (m) => opts.warns?.push(m),
    }),
  );
  app.all('*', (req, res) => {
    handled.push(`${req.method} ${req.path}`);
    res.json({ ok: true, secure: cookieIsSecure(req), cookie: cookieOptions(req) });
  });
  return { app, handled, watch };
}

describe('enforceHttps', () => {
  it('GET over http gets a 308 to the https URL', async () => {
    const { app, handled } = appWith({});
    const res = await request(app)
      .get('/xenon/api/v1/me?x=1')
      .set('X-Forwarded-Host', 'evil.example')
      .set('X-Forwarded-Proto', 'http');
    expect(res.status).to.equal(308);
    expect(res.headers.location).to.equal(`${PUBLIC}/xenon/api/v1/me?x=1`);
    const head = await request(app).head('/xenon/').set('X-Forwarded-Proto', 'http');
    expect(head.status).to.equal(308);
    expect(handled).to.deep.equal([]);
  });

  it('POST and PUT over http get 403 with an explicit message and are never handled', async () => {
    const { app, handled } = appWith({});
    for (const method of ['post', 'put', 'delete', 'patch'] as const) {
      const res = await request(app)[method]('/xenon/api/v1/auth/login').send({ a: 1 });
      expect(res.status, method).to.equal(403);
      expect(res.headers.location).to.equal(undefined);
      expect(res.body.message).to.match(/only accepts HTTPS/);
    }
    expect(handled).to.deep.equal([]);
  });

  it('https requests get HSTS', async () => {
    const { app } = appWith({});
    const res = await request(app).get('/xenon/api/v1/me').set('X-Forwarded-Proto', 'https');
    expect(res.status).to.equal(200);
    expect(res.headers['strict-transport-security']).to.equal(hstsHeader());
    expect(hstsHeader()).to.equal('max-age=31536000; includeSubDomains');
  });

  it('health, /wd/hub, the MCP path and node channels are excluded', async () => {
    const { app, handled } = appWith({});
    for (const p of ['/xenon/health', '/wd/hub/status', '/xenon/mcp', '/ws/nodes/media/1']) {
      expect((await request(app).get(p)).status, p).to.equal(200);
      expect((await request(app).post(p).send({})).status, p).to.equal(200);
    }
    expect(handled).to.have.length(8);
  });

  it('inactive when the public URL is not https', async () => {
    for (const publicUrl of [null, 'http://localhost:4723']) {
      const { app } = appWith({ publicUrl });
      const get = await request(app).get('/xenon/api/v1/me');
      expect(get.status).to.equal(200);
      expect(get.body.secure).to.equal(false);
      expect(get.headers['strict-transport-security']).to.equal(undefined);
      expect((await request(app).post('/xenon/api/v1/x').send({})).status).to.equal(200);
    }
  });

  it('inactive and warns when trust proxy is off', async () => {
    const warns: string[] = [];
    const { app } = appWith({ trustProxy: false, warns });
    expect(warns).to.have.length(1);
    expect(warns[0]).to.match(/XENON_TRUST_PROXY is off/);
    expect((await request(app).get('/xenon/api/v1/me')).status).to.equal(200);
    expect((await request(app).post('/xenon/api/v1/x').send({})).status).to.equal(200);
    expect(warns).to.have.length(1);
  });

  it('the session cookie is Secure whenever the public URL is https even without X-Forwarded-Proto', async () => {
    const { app } = appWith({ trustProxy: false });
    const res = await request(app).get('/xenon/api/v1/me');
    expect(res.body.cookie.secure).to.equal(true);
    // http://localhost development: Secure only by the connection.
    const dev = appWith({ publicUrl: 'http://localhost:4723' });
    expect((await request(dev.app).get('/x')).body.cookie.secure).to.equal(false);
    expect(
      (await request(dev.app).get('/x').set('X-Forwarded-Proto', 'https')).body.cookie.secure,
    ).to.equal(true);
  });

  it('trust proxy on and no X-Forwarded-Proto ever seen: nothing is redirected or refused, one warning, lab health reports it', async () => {
    const warns: string[] = [];
    const { app, handled, watch } = appWith({ warns, primed: false });
    // The probe is excluded and does not count.
    await request(app).get('/xenon/health');
    expect(watch.status().warning).to.equal(null);
    // A proxy that never sends the header: redirecting would bring the browser back here forever.
    const get = await request(app).get('/xenon/api/v1/me');
    expect(get.status).to.equal(200);
    expect(get.headers.location).to.equal(undefined);
    expect((await request(app).post('/xenon/api/v1/auth/login').send({})).status).to.equal(200);
    const health = await request(app).get('/xenon/api/v1/lab/health');
    expect(health.status).to.equal(200);
    expect(handled).to.deep.equal([
      'GET /xenon/health',
      'GET /xenon/api/v1/me',
      'POST /xenon/api/v1/auth/login',
      'GET /xenon/api/v1/lab/health',
    ]);
    expect(warns.filter((w) => /no request has carried X-Forwarded-Proto/.test(w))).to.have.length(
      1,
    );
    expect(watch.status().warning).to.match(/X-Forwarded-Proto/);
    // A direct plain-HTTP sign-in in this window does not stay signed in: say so.
    expect(warns.find((w) => /no request has carried/.test(w))).to.match(/Secure/);
    expect(watch.status().warning).to.match(/Secure/);

    const lab = new LabService(
      {
        node: { findMany: async () => [] },
        $queryRawUnsafe: async () => [
          { waiting: 0, oldest: null, quarantines: 0, cleanupFailures: 0 },
        ],
      } as any,
      {
        summary: async () => ({ current: { total: 0, passed: 0, failed: 0 }, runningNow: 0 }),
      } as any,
      () => null,
      () => watch.status(),
    );
    expect((await lab.health('org_a')).proxy?.warning).to.match(/X-Forwarded-Proto/);
  });

  it('enforcement starts once the proxy has been seen to send X-Forwarded-Proto', async () => {
    const { app, watch } = appWith({ primed: false });
    expect((await request(app).get('/xenon/api/v1/me')).status).to.equal(200);
    const secure = await request(app).get('/xenon/api/v1/me').set('X-Forwarded-Proto', 'https');
    expect(secure.status).to.equal(200);
    expect(secure.headers['strict-transport-security']).to.equal(hstsHeader());
    expect(watch.status()).to.deep.include({ forwardedProtoSeen: true, warning: null });
    // From now on plain HTTP is acted on, with or without the header.
    const plain = await request(app).get('/xenon/api/v1/me?a=1').set('X-Forwarded-Proto', 'http');
    expect(plain.status).to.equal(308);
    expect(plain.headers.location).to.equal(`${PUBLIC}/xenon/api/v1/me?a=1`);
    expect((await request(app).get('/xenon/api/v1/me')).status).to.equal(308);
    expect((await request(app).post('/xenon/api/v1/x').send({})).status).to.equal(403);
  });

  it('a request target that is not a plain path never leaves the public origin', async () => {
    const { app, handled } = appWith({});
    const targets = [
      '@evil.com/x',
      '//evil.com/x',
      '/\\evil.com',
      'http://evil.com/x',
      '/a%0d%0aX: y',
    ];
    for (const t of targets) {
      // supertest normalises targets, so send them raw.
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const port = (server.address() as any).port;
        const raw = await new Promise<string>((resolve, reject) => {
          const sock = net.connect(port, '127.0.0.1', () =>
            sock.write(
              `GET ${t} HTTP/1.1\r\nHost: x\r\nX-Forwarded-Proto: http\r\nConnection: close\r\n\r\n`,
            ),
          );
          let out = '';
          sock.on('data', (d) => (out += d));
          sock.on('end', () => resolve(out));
          sock.on('error', reject);
        });
        const loc = /^location: (.*)\r$/im.exec(raw)?.[1];
        expect(raw, t).to.match(/^HTTP\/1\.1 (308|400)/);
        if (loc !== undefined)
          expect(
            loc.startsWith(PUBLIC + '/') && !/^https:\/\/hub\.example\.com\/[/\\]/.test(loc),
            `${t} -> ${loc}`,
          ).to.equal(true);
      } finally {
        server.close();
      }
    }
    expect(handled).to.deep.equal([]);
  });

  it('safeTarget keeps a plain path and sends anything else to the root', () => {
    expect(safeTarget('/xenon/api/v1/me?a=1')).to.equal('/xenon/api/v1/me?a=1');
    expect(safeTarget('/a%0d%0a')).to.equal('/a%0d%0a'); // percent-encoded stays inert text
    for (const bad of [
      '/a\r\nX: y',
      '/a\tb',
      '/a\u007fb',
      '/a\u0000b',
      '/a b',
      '@evil.com',
      '//evil.com',
      '/\\evil.com',
      'http://evil.com/',
    ]) {
      expect(safeTarget(bad), JSON.stringify(bad)).to.equal('/');
    }
  });
});
