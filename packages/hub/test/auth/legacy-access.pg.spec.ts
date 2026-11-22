/**
 * The legacy, instance-wide /xenon/api routes need `legacy:access`, which only a platform admin
 * (the bootstrap principal included) holds. Routes that are already organisation-scoped stay
 * open to organisation roles. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import request from 'supertest';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { createHubServer } from '../../src/server';
import type { HubConfig } from '../../src/config';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const BOOTSTRAP = 'bootstrap-key';

const config: HubConfig = {
  port: 0,
  dbProvider: 'postgresql',
  databaseUrl: 'postgresql://unused',
  nodeToken: null,
  apiKey: BOOTSTRAP,
  allowedOrigins: [],
  isMultiNode: false,
  devMode: false,
};

const LEGACY: Array<[string, string]> = [
  ['get', '/xenon/api/devices'],
  ['get', '/xenon/api/devices/some-udid'],
  ['get', '/xenon/api/nodes'],
  ['get', '/xenon/api/session'],
  ['get', '/xenon/api/builds'],
  ['get', '/xenon/api/dashboard/overview'],
  ['get', '/xenon/api/apps'],
  ['post', '/xenon/api/apps'],
  ['get', '/xenon/api/control/some-udid/info'],
  ['post', '/xenon/api/control/some-udid/tap'],
  ['get', '/xenon/api/webhooks'],
  ['post', '/xenon/api/webhooks'],
  ['get', '/xenon/api/no-such-route'],
];

const EXEMPT: Array<[string, string]> = [
  ['get', '/xenon/api/v1/devices'],
  ['post', '/xenon/api/v1/sessions'],
  ['get', '/xenon/api/reservation'],
  ['post', '/xenon/api/reservation'],
  ['post', '/xenon/api/devices/some-udid/block'],
  ['post', '/xenon/api/devices/some-udid/unblock'],
  ['post', '/xenon/api/devices/some-udid/quarantine'],
  ['post', '/xenon/api/devices/some-udid/unquarantine'],
  ['post', '/xenon/api/devices/some-udid/tags'],
  ['get', '/xenon/api/devices/some-udid/tags'],
];

(TEST_DATABASE_URL ? describe : describe.skip)('Legacy route restriction', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let server: http.Server;
  let base: string;
  let adminKey: string;

  before(async () => {
    testDb = createTestDb('legacy_access_test');
    const sa = await testDb.db.serviceAccount.create({
      data: { organizationId: DEFAULT_ORG_ID, name: 'ci', role: 'org_admin', createdBy: 'test' },
    });
    const created: any = await new ApiKeyService(testDb.db).create({
      orgId: DEFAULT_ORG_ID,
      owner: { type: 'service_account', id: sa.id },
      name: 'admin',
      scopes: 'all',
    } as any);
    adminKey = created.key ?? created.secret ?? created.token;
    server = await createHubServer(config);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (testDb) await testDb.drop();
  });

  const call = (method: string, p: string, key: string) =>
    (request(base) as any)[method](p).set('X-Xenon-API-Key', key);

  it('answers 403 legacy:access to an organisation admin on every legacy route', async () => {
    const wrong: string[] = [];
    for (const [method, p] of LEGACY) {
      const res = await call(method, p, adminKey);
      if (res.status !== 403 || res.body?.permission !== 'legacy:access') {
        wrong.push(`${method.toUpperCase()} ${p} -> ${res.status}`);
      }
    }
    expect(wrong).to.deep.equal([]);
  });

  it('does not answer 403 legacy:access to an organisation admin on organisation-scoped routes', async () => {
    const wrong: string[] = [];
    for (const [method, p] of EXEMPT) {
      const res = await call(method, p, adminKey);
      if (res.status === 401 || res.body?.permission === 'legacy:access') {
        wrong.push(`${method.toUpperCase()} ${p} -> ${res.status}`);
      }
    }
    expect(wrong).to.deep.equal([]);
  });

  it('lets the bootstrap key through on every legacy route', async () => {
    const wrong: string[] = [];
    for (const [method, p] of LEGACY) {
      const res = await call(method, p, BOOTSTRAP);
      if (res.status === 401 || res.status === 403) wrong.push(`${method} ${p} -> ${res.status}`);
    }
    expect(wrong).to.deep.equal([]);
  });
});
