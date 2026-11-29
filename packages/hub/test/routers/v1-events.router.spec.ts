/**
 * The events stream's own edges, without a database: a stream whose subscription cannot be
 * opened ends with an `ended` line instead of hanging on pings or rejecting unhandled.
 */
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import type { Principal } from '../../src/auth/principal';
import { makeV1EventsRouter } from '../../src/routers/v1-events.router';

const principal: Principal = {
  orgId: 'org_mine',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
};

describe('v1 events router', () => {
  it('ends the stream cleanly when the subscription cannot be opened', async () => {
    const live = { subscribe: async () => Promise.reject(new Error('database away')) };
    const resolver = { resolve: async () => principal };
    const app = express();
    app.use((req, _res, next) => {
      (req as any).principal = principal;
      next();
    });
    app.use('/events', makeV1EventsRouter(live as any, resolver as any));
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    const realClear = global.clearInterval;
    let cleared = 0;
    (global as any).clearInterval = (t: any) => {
      cleared++;
      return realClear(t);
    };
    try {
      const res = await request(await listenLocal(app))
        .get('/events')
        .buffer(true)
        .parse((r, done) => {
          let body = '';
          r.on('data', (c: Buffer) => (body += c.toString()));
          r.on('end', () => done(null, body));
        });
      expect(res.status).to.equal(200);
      const lines = String(res.body)
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      expect(lines).to.deep.equal([
        { type: 'hello' },
        { type: 'ended', reason: 'events unavailable' },
      ]);
      // The ping and the credential re-check are both stopped.
      expect(cleared).to.be.at.least(2);
      await new Promise((r) => setImmediate(r));
      expect(unhandled).to.deep.equal([]);
    } finally {
      global.clearInterval = realClear;
      process.off('unhandledRejection', onUnhandled);
    }
  });

  /** The stream's lines until it ends. */
  const linesOf = async (app: express.Express) => {
    const res = await request(await listenLocal(app))
      .get('/events')
      .buffer(true)
      .parse((r, done) => {
        let body = '';
        r.on('data', (c: Buffer) => (body += c.toString()));
        r.on('end', () => done(null, body));
      });
    return String(res.body)
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
  };

  const appWith = (live: any, resolver: any, recheckMs?: number) => {
    const app = express();
    app.use((req, _res, next) => {
      (req as any).principal = principal;
      next();
    });
    app.use('/events', makeV1EventsRouter(live, resolver, recheckMs));
    return app;
  };

  it('re-checks the credential without counting it as use (touch: false)', async () => {
    const calls: unknown[] = [];
    let n = 0;
    const resolver = {
      resolve: async (_c: unknown, opts: unknown) => {
        calls.push(opts);
        // Allowed at the check after subscribing and the first re-check; gone at the second.
        return ++n < 3 ? principal : null;
      },
    };
    const live = { subscribe: async () => () => undefined };
    const lines = await linesOf(appWith(live, resolver, 30));
    expect(lines).to.deep.equal([
      { type: 'hello' },
      { type: 'ended', reason: 'no longer allowed to watch' },
    ]);
    expect(calls).to.have.length(3);
    for (const opts of calls) expect(opts).to.deep.equal({ touch: false });
  });

  it('ends at once a stream whose credential was revoked before its subscription was in place', async () => {
    let stopped = false;
    const resolver = { resolve: async () => null };
    const live = { subscribe: async () => () => void (stopped = true) };
    const started = Date.now();
    // The 10 s re-check never runs here: the check right after subscribing ends it.
    const lines = await linesOf(appWith(live, resolver));
    expect(Date.now() - started).to.be.below(2_000);
    expect(lines).to.deep.equal([
      { type: 'hello' },
      { type: 'ended', reason: 'no longer allowed to watch' },
    ]);
    expect(stopped).to.equal(true);
  });

  it('ends a stream whose principal no longer grants what it opened with (a lowered role)', async () => {
    let n = 0;
    const resolver = {
      // The check after subscribing sees the same principal; the next re-check a viewer.
      resolve: async () => (++n < 2 ? principal : { ...principal, role: 'viewer' }),
    };
    const live = { subscribe: async () => () => undefined };
    const lines = await linesOf(appWith(live, resolver, 30));
    expect(lines).to.deep.equal([{ type: 'hello' }, { type: 'ended', reason: 'access changed' }]);
  });

  it('ends a stream as not allowed when its credential now names another organisation', async () => {
    let n = 0;
    const resolver = {
      // An organisation switched in another tab: the same sign-in, somewhere else now.
      resolve: async () => (++n < 2 ? principal : { ...principal, orgId: 'org_elsewhere' }),
    };
    const live = { subscribe: async () => () => undefined };
    const lines = await linesOf(appWith(live, resolver, 30));
    expect(lines).to.deep.equal([
      { type: 'hello' },
      { type: 'ended', reason: 'no longer allowed to watch' },
    ]);
  });

  it('keeps the stream when the check after subscribing fails, and skips re-checks in flight', async () => {
    let calls = 0;
    let release: () => void = () => undefined;
    const resolver = {
      resolve: async () => {
        calls++;
        if (calls === 1) throw new Error('database away');
        // The first re-check hangs: the ticks behind it are skipped, not stacked.
        await new Promise<void>((r) => (release = r));
        return null;
      },
    };
    const live = { subscribe: async () => () => undefined };
    const server = await listenLocal(appWith(live, resolver, 20));
    const lines: any[] = [];
    const done = new Promise<void>((resolve) => {
      const req = request(server)
        .get('/events')
        .buffer(true)
        .parse((r, cb) => {
          let buf = '';
          r.on('data', (c: Buffer) => {
            buf += c.toString();
            let i: number;
            while ((i = buf.indexOf('\n')) >= 0) {
              lines.push(JSON.parse(buf.slice(0, i)));
              buf = buf.slice(i + 1);
            }
          });
          r.on('end', () => cb(null, null));
        });
      void req.then(() => resolve());
    });
    await new Promise((r) => setTimeout(r, 200));
    // Still open after the failed check, with one re-check in flight however many ticks passed.
    expect(lines).to.deep.equal([{ type: 'hello' }]);
    expect(calls).to.equal(2);
    release();
    await done;
    expect(lines).to.deep.equal([
      { type: 'hello' },
      { type: 'ended', reason: 'no longer allowed to watch' },
    ]);
  });
});
