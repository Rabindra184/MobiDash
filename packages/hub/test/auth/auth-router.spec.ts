/**
 * The sign-in route against a fake database: proxy trust (client address for the rate limiter,
 * forwarded protocol for the cookie's Secure flag) and the plain-HTTP warning.
 */
import { expect } from 'chai';
import type http from 'http';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import { hashPassword } from '../../src/auth/passwords';
import { makeLoginRouter, trustProxySetting } from '../../src/routers/auth.router';

const PASSWORD = 'correct horse battery staple';

describe('login route and proxy trust', function () {
  this.timeout(60_000);
  let hash: string;

  before(async () => {
    hash = await hashPassword(PASSWORD);
  });

  function app(trustProxy: boolean, warnings: string[] = []) {
    const db = {
      user: {
        findUnique: async ({ where }: any) =>
          where.email === 'ok@example.com'
            ? {
                id: 'u1',
                email: 'ok@example.com',
                name: 'Ok',
                passwordHash: hash,
                status: 'active',
                platformAdmin: false,
              }
            : null,
        update: async () => ({}),
      },
      membership: {
        findMany: async () => [
          { organizationId: 'org_default', role: 'engineer', organization: { name: 'Default' } },
        ],
      },
      // No SSO settings: local passwords are allowed.
      ssoConfig: { findUnique: async () => null },
    };
    const sessions = {
      create: async () => ({
        token: 't'.repeat(43),
        csrfToken: 'c',
        expiresAt: new Date(Date.now() + 60_000),
      }),
    } as any;
    const a = express();
    a.set('trust proxy', trustProxySetting(trustProxy));
    a.use(express.json());
    a.use(
      '/auth',
      makeLoginRouter({
        db,
        sessions,
        limiter: new LoginRateLimiter(),
        warn: (m: string) => warnings.push(m),
      }),
    );
    return a;
  }

  const fail = (a: http.Server, email: string, xff?: string) => {
    const r = request(a).post('/auth/login').send({ email, password: 'wrong password!!' });
    return xff ? r.set('X-Forwarded-For', xff) : r;
  };

  it('ignores X-Forwarded-For for the per-address limit when proxy trust is off', async () => {
    const a = await listenLocal(app(false));
    for (let i = 0; i < 20; i++) await fail(a, `u${i}@example.com`, `203.0.113.${i}`).expect(401);
    await fail(a, 'another@example.com', '198.51.100.1').expect(429);
  });

  it('limits two forwarded addresses separately when proxy trust is on', async () => {
    const a = await listenLocal(app(true));
    for (let i = 0; i < 20; i++) await fail(a, `u${i}@example.com`, '203.0.113.1').expect(401);
    await fail(a, 'another@example.com', '203.0.113.1').expect(429);
    await fail(a, 'another@example.com', '203.0.113.2').expect(401);
  });

  const cookieOf = async (a: express.Express, headers: Record<string, string>) => {
    let r = request(await listenLocal(a))
      .post('/auth/login')
      .send({ email: 'ok@example.com', password: PASSWORD });
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    const res = await r.expect(200);
    return (res.headers['set-cookie'] as any)[0].split(';').map((s: string) => s.trim());
  };

  it('sets Secure for a forwarded https request only when proxy trust is on', async () => {
    expect(await cookieOf(app(true), { 'X-Forwarded-Proto': 'https' })).to.include('Secure');
    expect(await cookieOf(app(false), { 'X-Forwarded-Proto': 'https' })).to.not.include('Secure');
    const plain = await cookieOf(app(true), {});
    expect(plain).to.not.include('Secure');
    expect(plain).to.include('Path=/');
  });

  it('warns once when a sign-in succeeds over plain HTTP from a non-loopback address', async () => {
    const warnings: string[] = [];
    const a = app(true, warnings);
    await cookieOf(a, {}); // loopback: no warning
    expect(warnings).to.deep.equal([]);
    await cookieOf(a, { 'X-Forwarded-For': '198.51.100.7', 'X-Forwarded-Proto': 'https' });
    expect(warnings).to.deep.equal([]);
    await cookieOf(a, { 'X-Forwarded-For': '198.51.100.7' });
    await cookieOf(a, { 'X-Forwarded-For': '198.51.100.8' });
    expect(warnings).to.have.length(1);
    expect(warnings[0]).to.match(/plain HTTP/);
    expect(warnings[0]).to.not.include('198.51.100');
  });

  describe('the dummy hash for unknown emails', () => {
    function routerWith(dummy: () => Promise<string>) {
      const db = { user: { findUnique: async () => null, update: async () => ({}) } };
      const a = express();
      a.use(express.json());
      a.use(
        '/auth',
        makeLoginRouter({
          db,
          sessions: {} as any,
          limiter: new LoginRateLimiter(),
          dummyHash: dummy,
        }),
      );
      return a;
    }

    it('is computed when the router is built, not on the first unknown email', async () => {
      let calls = 0;
      routerWith(async () => {
        calls++;
        return hash;
      });
      // Started at build (in a microtask), before any request arrives.
      await new Promise((r) => setImmediate(r));
      expect(calls).to.equal(1);
    });

    it('answers 401 for an unknown email even when the dummy work fails, and retries it', async () => {
      let calls = 0;
      const a = routerWith(async () => {
        calls++;
        throw new Error('scrypt unavailable');
      });
      await new Promise((r) => setImmediate(r));
      for (let i = 0; i < 2; i++) {
        const res = await request(await listenLocal(a))
          .post('/auth/login')
          .send({ email: `nobody${i}@example.com`, password: 'whatever it is' });
        expect(res.status).to.equal(401);
        expect(res.body).to.deep.equal({ error: 'Invalid email or password' });
      }
      // A failed attempt is not cached: each later need tries again.
      expect(calls).to.equal(3);
    });

    it('copes with a factory that throws synchronously', async () => {
      let calls = 0;
      const a = routerWith((() => {
        calls++;
        throw new Error('sync failure');
      }) as any);
      await new Promise((r) => setImmediate(r));
      const res = await request(await listenLocal(a))
        .post('/auth/login')
        .send({ email: 'nobody@example.com', password: 'whatever it is' });
      expect(res.status).to.equal(401);
      expect(res.body).to.deep.equal({ error: 'Invalid email or password' });
      expect(calls).to.equal(2);
    });
  });
});
