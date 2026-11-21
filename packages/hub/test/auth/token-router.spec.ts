/**
 * The one-time-link routes against fake services: a failure must never write the raw token
 * (credential) to the log, whichever route it came through.
 */
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { LoginRateLimiter } from '../../src/auth/LoginRateLimiter';
import { makeTokenRouter } from '../../src/routers/auth.router';

const SECRET = 'S3cretTokenValueThatMustNeverBeLogged_0123456789';

describe('token routes logging', () => {
  let lines: string[];
  const original = console.error;
  beforeEach(() => {
    lines = [];
    console.error = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  });
  afterEach(() => {
    console.error = original;
  });

  function app() {
    const boom = async () => {
      throw new Error('database is down');
    };
    const a = express();
    a.use(express.json());
    a.use(
      '/auth',
      makeTokenRouter({
        db: {},
        sessions: {} as any,
        users: {} as any,
        tokens: { peek: boom, consume: boom } as any,
        accountLimiter: new LoginRateLimiter(),
      }),
    );
    return a;
  }

  for (const route of ['token', 'accept-invite', 'reset-password']) {
    it(`never logs the token when POST /${route} fails`, async () => {
      const res = await request(await listenLocal(app()))
        .post(`/auth/${route}`)
        .send({ token: SECRET, password: 'whatever password here' });
      expect(res.status).to.equal(500);
      expect(lines.length).to.be.greaterThan(0);
      expect(lines.join('\n')).to.not.include(SECRET);
      expect(lines.join('\n')).to.include(`/${route}`);
    });
  }

  it('does not route a token in the URL path any more', async () => {
    const res = await request(await listenLocal(app())).get(`/auth/token/${SECRET}`);
    expect(res.status).to.equal(404);
    expect(lines.join('\n')).to.not.include(SECRET);
  });
});
