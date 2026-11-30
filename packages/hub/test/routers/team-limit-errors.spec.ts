/**
 * Team device limits (docs/adr/0046) at the routers: the services' refusals reach the caller as
 * their codes, never as a 500.
 */
import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import type { Principal } from '../../src/auth/principal';
import { TeamRequiredError } from '../../src/device/selection';
import { TeamQuotaError } from '../../src/lease/LeaseService';
import { createReservationRouter } from '../../src/routers/reservation.router';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';

const principal: Principal = {
  orgId: 'org_mine',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
};

function app(mount: (app: express.Express) => void) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.principal = principal;
    next();
  });
  mount(a);
  return a;
}

describe('team device limit errors at the routers', () => {
  it('answers a session that must name its team with 400 team_required', async () => {
    const sessions = {
      create: async () => {
        throw new TeamRequiredError();
      },
    };
    const res = await request(
      await listenLocal(app((a) => a.use('/v1/sessions', makeV1SessionRouter(sessions as any)))),
    )
      .post('/v1/sessions')
      .send({ capabilities: { 'xenon:pool': 'shared' } })
      .expect(400);
    expect(res.body.error).to.equal('team_required');
  });

  it('answers a reservation over its team limit with 409 quota_exceeded', async () => {
    const manager = {
      reserve: async () => {
        throw new TeamQuotaError('t1', 2, 2);
      },
    };
    const res = await request(
      await listenLocal(app((a) => a.use('/reservation', createReservationRouter(manager as any)))),
    )
      .post('/reservation/d1/reserve')
      .send({ duration: '1h' })
      .expect(409);
    expect(res.body).to.deep.include({ success: false, error: 'quota_exceeded' });
  });
});
