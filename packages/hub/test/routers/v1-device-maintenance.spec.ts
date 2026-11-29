import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import type { Principal, Role } from '../../src/auth/principal';
import { makeV1DeviceRouter } from '../../src/routers/v1-device.router';
import {
  DeviceNotFoundError,
  DeviceStateConflictError,
  type DeviceTarget,
} from '../../src/device/DeviceAdminService';

const MINE = 'org_mine';

function principal(role: Role): Principal {
  return {
    orgId: MINE,
    actor: { type: 'user', id: 'u1' },
    role,
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
}

/** One device, `d1`, in MINE; `other` belongs to another organisation. */
function fakes() {
  const rows: Record<string, any> = {
    d1: { id: 'd1', udid: 'u-1', organizationId: MINE, tags: null },
    other: { id: 'other', udid: 'u-2', organizationId: 'org_theirs', tags: null },
  };
  const calls: unknown[][] = [];
  let leased = false;
  const change = (name: string) => async (org: string, target: DeviceTarget, reason?: string) => {
    calls.push([name, org, target, reason]);
    const row = typeof target === 'string' ? undefined : rows[target.deviceId];
    if (!row || row.organizationId !== org) throw new DeviceNotFoundError('?');
    if (leased) throw new DeviceStateConflictError(row.udid, 'LEASED' as any, name);
    return 'MAINTENANCE';
  };
  const admin = {
    enterMaintenance: change('block'),
    exitMaintenance: change('unblock'),
    quarantine: change('quarantine'),
    unquarantine: change('unquarantine'),
  };
  const db = {
    device: {
      findFirst: async ({ where }: any) => {
        const r = rows[where.id];
        return r && r.organizationId === where.organizationId ? r : null;
      },
      updateMany: async ({ where, data }: any) => {
        const r = rows[where.id];
        if (r && r.organizationId === where.organizationId) Object.assign(r, data);
        return { count: r ? 1 : 0 };
      },
    },
  };
  return { admin, db, calls, lease: () => (leased = true) };
}

function appAs(role: Role, f: ReturnType<typeof fakes>, hidden: string[] = []) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.principal = principal(role);
    next();
  });
  app.use(
    '/v1/devices',
    makeV1DeviceRouter(f.db, { isConnected: () => true }, undefined, {
      admin: f.admin as any,
      visibility: {
        deviceHidden: async (_p: Principal, udid: string) => hidden.includes(udid),
        hiddenUdids: async () => new Set(hidden),
      } as any,
    }),
  );
  return app;
}

describe('v1 device maintenance routes', () => {
  it("blocks an available device of the caller's organisation", async () => {
    const f = fakes();
    const res = await request(await listenLocal(appAs('org_admin', f)))
      .post('/v1/devices/d1/block')
      .send({ reason: 'cracked screen' })
      .expect(200);
    expect(res.body).to.deep.include({ id: 'd1', udid: 'u-1', state: 'MAINTENANCE' });
    expect(f.calls[0]).to.deep.equal([
      'block',
      MINE,
      { deviceId: 'd1', udid: 'u-1' },
      'cracked screen',
    ]);
  });

  it("returns 404 for another organisation's device", async () => {
    const f = fakes();
    for (const action of ['block', 'unblock', 'quarantine', 'unquarantine']) {
      await request(await listenLocal(appAs('org_admin', f)))
        .post(`/v1/devices/other/${action}`)
        .send({ reason: 'x' })
        .expect(404);
    }
    await request(await listenLocal(appAs('org_admin', f)))
      .get('/v1/devices/other/tags')
      .expect(404);
    await request(await listenLocal(appAs('org_admin', f)))
      .put('/v1/devices/other/tags')
      .send({ tags: ['a'] })
      .expect(404);
  });

  it('returns 404 for a device a team pool hides from the caller', async () => {
    const f = fakes();
    const app = await listenLocal(appAs('org_admin', f, ['u-1']));
    for (const action of ['block', 'unblock', 'quarantine', 'unquarantine']) {
      await request(app).post(`/v1/devices/d1/${action}`).send({ reason: 'x' }).expect(404);
    }
    await request(app).get('/v1/devices/d1/tags').expect(404);
    await request(app)
      .put('/v1/devices/d1/tags')
      .send({ tags: ['a'] })
      .expect(404);
    expect(f.calls).to.have.length(0);
  });

  it('refuses an empty reason', async () => {
    const f = fakes();
    const app = await listenLocal(appAs('org_admin', f));
    await request(app).post('/v1/devices/d1/block').send({ reason: '' }).expect(400);
    await request(app).post('/v1/devices/d1/quarantine').send({ reason: '' }).expect(400);
    expect(f.calls).to.have.length(0);
  });

  it('returns 403 for a viewer and an engineer', async () => {
    const f = fakes();
    await request(await listenLocal(appAs('viewer', f)))
      .post('/v1/devices/d1/block')
      .expect(403);
    await request(await listenLocal(appAs('viewer', f)))
      .put('/v1/devices/d1/tags')
      .send({ tags: ['a'] })
      .expect(403);
    await request(await listenLocal(appAs('engineer', f)))
      .post('/v1/devices/d1/block')
      .expect(403);
    await request(await listenLocal(appAs('engineer', f)))
      .get('/v1/devices/d1/tags')
      .expect(200);
    expect(f.calls).to.have.length(0);
  });

  it('returns 409 while the device is leased', async () => {
    const f = fakes();
    f.lease();
    await request(await listenLocal(appAs('org_admin', f)))
      .post('/v1/devices/d1/block')
      .expect(409);
  });

  it('requires a reason to quarantine', async () => {
    const f = fakes();
    await request(await listenLocal(appAs('org_admin', f)))
      .post('/v1/devices/d1/quarantine')
      .send({})
      .expect(400);
  });

  it('round-trips tags', async () => {
    const f = fakes();
    const app = await listenLocal(appAs('org_admin', f));
    await request(app)
      .put('/v1/devices/d1/tags')
      .send({ tags: ['lab', 'smoke'] })
      .expect(200);
    const res = await request(app).get('/v1/devices/d1/tags').expect(200);
    expect(res.body).to.deep.equal({ tags: ['lab', 'smoke'] });
    await request(app).put('/v1/devices/d1/tags').send({ tags: 'nope' }).expect(400);
  });
});
