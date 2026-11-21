import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { csrfGuard } from '../../src/auth/middleware';
import type { Principal } from '../../src/auth/principal';

const base: Principal = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
};
const cookie: Principal = { ...base, via: 'cookie', sessionId: 's1' };

function app(principal: Principal | undefined, lookup?: (id: string) => Promise<string | null>) {
  const a = express();
  a.use((req, _res, next) => {
    req.principal = principal;
    next();
  });
  a.use(csrfGuard({ csrfTokenFor: lookup ?? (async (id) => (id === 's1' ? 'tok-1' : null)) }));
  a.all('/x', (_req, res) => res.json({ ok: true }));
  return a;
}

describe('csrfGuard', () => {
  it('refuses a cookie-authenticated POST, PUT, PATCH or DELETE without the header', async () => {
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await request(await listenLocal(app(cookie)))[method]('/x');
      expect(res.status, method).to.equal(403);
      expect(res.body.error).to.match(/CSRF/);
    }
  });

  it('refuses a wrong token', async () => {
    await request(await listenLocal(app(cookie)))
      .post('/x')
      .set('X-Xenon-CSRF', 'tok-2')
      .expect(403);
    await request(await listenLocal(app(cookie)))
      .post('/x')
      .set('X-Xenon-CSRF', '')
      .expect(403);
  });

  it('passes a cookie-authenticated mutation carrying the session token', async () => {
    await request(await listenLocal(app(cookie)))
      .post('/x')
      .set('X-Xenon-CSRF', 'tok-1')
      .expect(200);
  });

  it('refuses when the session has no token any more', async () => {
    const gone = { ...cookie, sessionId: 'gone' };
    await request(await listenLocal(app(gone)))
      .post('/x')
      .set('X-Xenon-CSRF', 'tok-1')
      .expect(403);
  });

  it('never asks for it on GET, or from API-key and bootstrap callers', async () => {
    await request(await listenLocal(app(cookie)))
      .get('/x')
      .expect(200);
    await request(await listenLocal(app(base)))
      .post('/x')
      .expect(200);
    await request(await listenLocal(app({ ...base, via: 'bootstrap' })))
      .delete('/x')
      .expect(200);
    await request(await listenLocal(app(undefined)))
      .post('/x')
      .expect(200);
  });

  it('answers 503 when the token cannot be read', async () => {
    const broken = async () => {
      throw new Error('db down');
    };
    await request(await listenLocal(app(cookie, broken)))
      .post('/x')
      .set('X-Xenon-CSRF', 'tok-1')
      .expect(503);
  });
});
