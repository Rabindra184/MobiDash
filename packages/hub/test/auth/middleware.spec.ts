import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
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

function app() {
  const resolver = new PrincipalResolver({
    bootstrapKey: 'boot',
    devMode: false,
    keys: { verify: async (k) => (k === 'xk_eng' ? engineer : null) },
  });
  const a = express();
  a.use(requireAuth(resolver));
  a.get('/who', (req, res) => res.json({ actor: req.principal?.actor }));
  a.get('/xenon/api/v1/devices/:udid/screen', (req, res) =>
    res.json({ actor: req.principal?.actor }),
  );
  a.get('/nodes', requirePermission('nodes:manage'), (_req, res) => res.json({ ok: true }));
  a.get('/devices', requirePermission('devices:read'), (_req, res) => res.json({ ok: true }));
  return a;
}

describe('auth middleware', () => {
  it('401s without a credential', async () => {
    const res = await request(await listenLocal(app())).get('/who');
    expect(res.status).to.equal(401);
    expect(res.body).to.deep.equal({ error: 'Unauthorized' });
  });

  it('401s with a wrong key', async () => {
    await request(await listenLocal(app()))
      .get('/who')
      .set('X-Xenon-API-Key', 'bad')
      .expect(401);
  });

  it('sets req.principal for a valid key', async () => {
    const res = await request(await listenLocal(app()))
      .get('/who')
      .set('X-Xenon-API-Key', 'boot')
      .expect(200);
    expect(res.body.actor).to.deep.equal({ type: 'bootstrap', id: 'bootstrap' });
  });

  it('never takes an API key from the query string, media paths included', async () => {
    await request(await listenLocal(app()))
      .get('/who?apiKey=boot')
      .expect(401);
    await request(await listenLocal(app()))
      .get('/xenon/api/v1/devices/u1/screen?apiKey=boot')
      .expect(401);
  });

  it('requirePermission 403s an engineer on nodes:manage', async () => {
    const res = await request(await listenLocal(app()))
      .get('/nodes')
      .set('Authorization', 'Bearer xk_eng');
    expect(res.status).to.equal(403);
    expect(res.body).to.deep.equal({ error: 'Forbidden', permission: 'nodes:manage' });
  });

  it('requirePermission passes a permitted principal', async () => {
    await request(await listenLocal(app()))
      .get('/devices')
      .set('Authorization', 'Bearer xk_eng')
      .expect(200);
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
    a.get('/devices/:udid/screen', (_req, res) => res.json({ ok: true }));
    const res = await request(await listenLocal(a))
      .get('/who')
      .set('X-Xenon-API-Key', 'xk_secretsecret');
    expect(res.status).to.equal(503);
    expect(res.body).to.deep.equal({ error: 'Authentication unavailable' });
    expect(res.text).to.not.include('secretsecret');

    // The log line names the method, the path with ids masked and a short request id (also in a
    // response header), never the credential or the query string.
    const lines: string[] = [];
    const original = console.error;
    console.error = (line: string) => lines.push(String(line));
    let logged: request.Response;
    try {
      logged = await request(await listenLocal(a))
        .get('/devices/emulator-5554/screen?token=xst1.querysecret')
        .set('X-Xenon-API-Key', 'xk_secretsecret');
    } finally {
      console.error = original;
    }
    expect(logged.status).to.equal(503);
    const id = logged.headers['x-xenon-request-id'];
    expect(id).to.match(/^[0-9a-f]{8}$/);
    const line = lines.find((l) => l.includes('Authentication unavailable'));
    expect(line).to.include(`GET /devices/:id/screen [${id}]`);
    expect(line).to.include('db down');
    expect(line).to.not.include('secret');
    expect(line).to.not.include('emulator-5554');
  });
});
