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
});
