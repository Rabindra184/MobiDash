import { expect } from 'chai';
import express from 'express';
import request from 'supertest';
import { makeLabRouter } from '../../src/routers/v1-lab.router';
import type { Principal } from '../../src/auth/principal';

const principal: Principal = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'viewer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
};

/** A Lab health answer with one stream on a visible device and one on a team-hidden one. */
const health = {
  generatedAt: new Date().toISOString(),
  nodes: [],
  devices: { total: 2, byLifecycle: {}, byConnection: {} },
  attention: [],
  queue: { waiting: 0, oldestQueuedAt: null, oldestWaitMs: null },
  last24h: {},
  alerts: [],
  streams: {
    available: true,
    open: [
      { deviceId: 'shown', name: 'Shared Pixel' },
      { deviceId: 'pooled', name: 'Team Pixel' },
    ],
    lastHour: {
      starts: 2,
      failedStarts: 3,
      failingDevices: [
        { deviceId: 'pooled', name: 'Team Pixel', failures: 2 },
        { deviceId: 'shown', name: 'Shared Pixel', failures: 1 },
      ],
    },
  },
};

const appFor = (hidden: string[]) => {
  const app = express();
  app.use((req, _res, next) => {
    req.principal = principal;
    next();
  });
  app.use(
    '/lab',
    makeLabRouter(
      { health: async () => structuredClone(health) } as any,
      { list: async () => [] } as any,
      { hiddenDeviceIds: async () => hidden } as any,
    ),
  );
  return app;
};

describe('Lab health streams and team visibility (STR-012, ADR-0038)', () => {
  it('leaves a hidden device out of the open screens and the failing list, keeping the totals', async () => {
    const { body } = await request(appFor(['pooled']))
      .get('/lab/health')
      .expect(200);
    expect(body.streams.open.map((o: any) => o.deviceId)).to.deep.equal(['shown']);
    expect(body.streams.lastHour.failingDevices.map((f: any) => f.deviceId)).to.deep.equal([
      'shown',
    ]);
    expect(body.streams.lastHour).to.include({ starts: 2, failedStarts: 3 });
    expect(JSON.stringify(body)).to.not.include('Team Pixel');
  });

  it('shows every stream to someone who sees every device', async () => {
    const { body } = await request(appFor([])).get('/lab/health').expect(200);
    expect(body.streams.open).to.have.length(2);
    expect(body.streams.lastHour.failingDevices).to.have.length(2);
  });
});
