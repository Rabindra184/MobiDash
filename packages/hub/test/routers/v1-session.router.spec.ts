import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import type { Principal } from '../../src/auth/principal';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';

const MINE = 'org_mine';

function principal(orgId: string): Principal {
  return {
    orgId,
    actor: { type: 'user', id: 'u1' },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
}

/** A session service that knows one allocated session, in MINE. */
function fakeSessions() {
  const calls: unknown[][] = [];
  const allocated = { status: 'ALLOCATED', sessionId: 's1' };
  return {
    calls,
    service: {
      create: async (...args: unknown[]) => {
        calls.push(['create', ...args]);
        return allocated;
      },
      get: async (id: string, orgId: string) => (id === 's1' && orgId === MINE ? allocated : null),
      creatorOf: async (id: string, orgId: string) =>
        id === 's1' && orgId === MINE ? { createdByType: 'user', createdById: 'u1' } : null,
      renew: async (id: string, orgId: string) =>
        id === 's1' && orgId === MINE ? '2026-11-21T12:00:00.000Z' : null,
      end: async (id: string, orgId: string) => id === 's1' && orgId === MINE,
    },
  };
}

function appAs(orgId: string, service: unknown) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.principal = principal(orgId);
    next();
  });
  app.use('/v1/sessions', makeV1SessionRouter(service as any));
  return app;
}

describe('v1 session router organisation scoping', () => {
  it("creates the session for the caller's principal", async () => {
    const { calls, service } = fakeSessions();
    await request(await listenLocal(appAs(MINE, service)))
      .post('/v1/sessions')
      .send({ capabilities: { platformName: 'Android' } })
      .expect(201);
    expect(calls[0][1]).to.deep.include({ orgId: MINE, actor: { type: 'user', id: 'u1' } });
    expect(calls[0][2]).to.deep.equal({ platformName: 'Android' });
  });

  it("answers 404 for another organisation's session on get, renew and delete", async () => {
    const { service } = fakeSessions();
    const theirs = appAs('org_other', service);
    await request(await listenLocal(theirs))
      .get('/v1/sessions/s1')
      .expect(404);
    await request(await listenLocal(theirs))
      .post('/v1/sessions/s1/renew')
      .send({})
      .expect(404);
    await request(await listenLocal(theirs))
      .delete('/v1/sessions/s1')
      .expect(404);

    const mine = appAs(MINE, service);
    await request(await listenLocal(mine))
      .get('/v1/sessions/s1')
      .expect(200);
    await request(await listenLocal(mine))
      .post('/v1/sessions/s1/renew')
      .send({})
      .expect(200);
    await request(await listenLocal(mine))
      .delete('/v1/sessions/s1')
      .expect(204);
  });
});
