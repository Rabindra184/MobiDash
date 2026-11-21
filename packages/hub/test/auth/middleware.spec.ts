import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { requireAuth, requirePermission } from '../../src/auth/middleware';
import type { Principal } from '../../src/auth/principal';

const engineer: Principal = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
};

function app(allowQuery = false) {
  const resolver = new PrincipalResolver({
    bootstrapKey: 'boot',
    devMode: false,
    keys: { verify: async (k) => (k === 'xk_eng' ? engineer : null) },
  });
  const a = express();
  a.use(requireAuth(resolver, { allowQuery }));
  a.get('/who', (req, res) => res.json({ actor: req.principal?.actor }));
  a.get('/nodes', requirePermission('nodes:manage'), (_req, res) => res.json({ ok: true }));
  a.get('/devices', requirePermission('devices:read'), (_req, res) => res.json({ ok: true }));
  return a;
}

describe('auth middleware', () => {
  it('401s without a credential', async () => {
    const res = await request(app()).get('/who');
    expect(res.status).to.equal(401);
    expect(res.body).to.deep.equal({ error: 'Unauthorized' });
  });

  it('401s with a wrong key', async () => {
    await request(app()).get('/who').set('X-Xenon-API-Key', 'bad').expect(401);
  });

  it('sets req.principal for a valid key', async () => {
    const res = await request(app()).get('/who').set('X-Xenon-API-Key', 'boot').expect(200);
    expect(res.body.actor).to.deep.equal({ type: 'bootstrap', id: 'bootstrap' });
  });

  it('honours the query key only when allowQuery', async () => {
    await request(app()).get('/who?apiKey=boot').expect(401);
    await request(app(true)).get('/who?apiKey=boot').expect(200);
  });

  it('requirePermission 403s an engineer on nodes:manage', async () => {
    const res = await request(app()).get('/nodes').set('Authorization', 'Bearer xk_eng');
    expect(res.status).to.equal(403);
    expect(res.body).to.deep.equal({ error: 'Forbidden', permission: 'nodes:manage' });
  });

  it('requirePermission passes a permitted principal', async () => {
    await request(app()).get('/devices').set('Authorization', 'Bearer xk_eng').expect(200);
  });

  it('answers 503 JSON, without the credential, when the verifier throws', async () => {
    const resolver = new PrincipalResolver({
      bootstrapKey: 'boot',
      devMode: false,
      keys: {
        verify: async () => {
          throw new Error('db down');
        },
      },
    });
    const a = express();
    a.use(requireAuth(resolver));
    a.get('/who', (_req, res) => res.json({ ok: true }));
    const res = await request(a).get('/who').set('X-Xenon-API-Key', 'xk_secretsecret');
    expect(res.status).to.equal(503);
    expect(res.body).to.deep.equal({ error: 'Authentication unavailable' });
    expect(res.text).to.not.include('secretsecret');
  });
});
