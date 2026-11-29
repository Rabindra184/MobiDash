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
import { LinkMailer } from '../../src/auth/LinkMailer';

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

describe('forgot-password by email', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  function setup(configured = true) {
    const sent: { to: string; subject: string; text: string }[] = [];
    const resets: string[] = [];
    const users: Record<string, any> = {
      'ann@example.com': {
        id: 'u1',
        email: 'ann@example.com',
        status: 'active',
        passwordHash: 'h',
      },
      'off@example.com': {
        id: 'u2',
        email: 'off@example.com',
        status: 'disabled',
        passwordHash: 'h',
      },
      'new@example.com': {
        id: 'u3',
        email: 'new@example.com',
        status: 'active',
        passwordHash: null,
      },
    };
    const mailer = new LinkMailer(
      configured
        ? { smtpUrl: 'smtp://mail.invalid:25', publicUrl: 'https://hub.example.com' }
        : { publicUrl: 'https://hub.example.com' },
      { send: async (m) => void sent.push(m) },
    );
    const a = express();
    a.use(express.json());
    a.use(
      '/auth',
      makeTokenRouter({
        db: { user: { findUnique: async ({ where }: any) => users[where.email] ?? null } },
        sessions: {} as any,
        // No organisation here turns local passwords off (local-password-policy.pg.spec.ts does).
        users: { passwordUsable: async () => true } as any,
        tokens: {
          createReset: async (userId: string) => {
            resets.push(userId);
            return {
              url: `https://hub.example.com/xenon/#/reset/tok-${userId}`,
              expiresAt: new Date(0),
            };
          },
        } as any,
        accountLimiter: new LoginRateLimiter(),
        mailer,
        forgotLimiter: new LoginRateLimiter({ emailLimit: 2 }),
      }),
    );
    return { a, sent, resets };
  }

  it('says whether the sign-in page may offer it', async () => {
    const on = await request(await listenLocal(setup().a)).get('/auth/options');
    expect(on.body).to.deep.equal({ passwordResetByEmail: true });
    const off = await request(await listenLocal(setup(false).a)).get('/auth/options');
    expect(off.body).to.deep.equal({ passwordResetByEmail: false });
    const refused = await request(await listenLocal(setup(false).a))
      .post('/auth/forgot-password')
      .send({ email: 'ann@example.com' });
    expect([refused.status, refused.body.error]).to.deep.equal([503, 'reset_by_email_unavailable']);
  });

  it('answers the same for any address and emails only an account that can sign in', async () => {
    const { a, sent, resets } = setup();
    const server = await listenLocal(a);
    const bodies: string[] = [];
    for (const email of [
      'Ann@Example.com',
      'nobody@example.com',
      'off@example.com',
      'new@example.com',
    ]) {
      const res = await request(server).post('/auth/forgot-password').send({ email });
      expect(res.status).to.equal(202);
      bodies.push(JSON.stringify(res.body));
    }
    expect(new Set(bodies).size).to.equal(1);
    await sleep(20);
    expect(resets).to.deep.equal(['u1']);
    expect(sent.map((m) => m.to)).to.deep.equal(['ann@example.com']);
    expect(sent[0].text).to.include('https://hub.example.com/xenon/#/reset/tok-u1');
  });

  it('limits requests per address', async () => {
    const { a } = setup();
    const server = await listenLocal(a);
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push(
        (await request(server).post('/auth/forgot-password').send({ email: 'ann@example.com' }))
          .status,
      );
    }
    expect(statuses).to.deep.equal([202, 202, 429]);
  });
});
