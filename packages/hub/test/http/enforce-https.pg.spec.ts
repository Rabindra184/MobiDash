import { expect } from 'chai';
import http from 'http';
import request from 'supertest';
import { createHubServer } from '../../src/server';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

(TEST_DATABASE_URL ? describe : describe.skip)('HTTPS enforcement in the real Hub', function () {
  this.timeout(120_000);
  let testDb: TestDb;
  let server: http.Server;
  const PUBLIC = 'https://hub.example.com';

  before(async () => {
    testDb = createTestDb('enforce_https_test');
    server = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: null,
      apiKey: 'enforce-https-bootstrap',
      allowedOrigins: [],
      isMultiNode: false,
      devMode: false,
      publicUrl: PUBLIC,
      trustProxy: true,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  after(async () => {
    if (server) {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    if (testDb) await testDb.drop();
  });

  const plain = { 'X-Forwarded-Proto': 'http' };

  it('GET over plain HTTP is a 308 to the public origin; POST is a 403', async () => {
    const get = await request(server).get('/xenon/api/v1/me?a=1').set(plain);
    expect(get.status).to.equal(308);
    expect(get.headers.location).to.equal(`${PUBLIC}/xenon/api/v1/me?a=1`);
    const post = await request(server).post('/xenon/api/v1/auth/login').set(plain).send({});
    expect(post.status).to.equal(403);
    expect(post.body.message).to.match(/only accepts HTTPS/);
  });

  it('excluded paths pass over plain HTTP, and similar-looking ones do not', async () => {
    for (const p of ['/xenon/health', '/wd/hub/status', '/xenon/mcp']) {
      const res = await request(server).get(p).set(plain);
      expect(res.status, p).to.not.equal(308);
      expect(res.status, p).to.not.equal(403);
    }
    for (const p of ['/xenon/healthz', '/wd/hubx', '/ws/nodesXYZ']) {
      const res = await request(server).get(p).set(plain);
      expect(res.status, p).to.equal(308);
    }
  });

  it("a secure request carries only the Hub's own HSTS value (a second header would join with a comma)", async () => {
    const res = await request(server)
      .get('/xenon/api/v1/auth/sso/options')
      .set('X-Forwarded-Proto', 'https');
    expect(res.headers['strict-transport-security']).to.equal(
      'max-age=31536000; includeSubDomains',
    );
    const plainRes = await request(server).get('/xenon/health').set(plain);
    expect(plainRes.headers['strict-transport-security']).to.equal(undefined);
  });

  describe('behind a proxy that never sent X-Forwarded-Proto', () => {
    let fresh: http.Server;
    const key = { 'X-Xenon-API-Key': 'enforce-https-bootstrap' };

    before(async () => {
      // Its own Hub: what it has seen of its proxy is per process and starts empty. The v1
      // path (multi-Node with a Node token) is where lab health is served.
      fresh = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enforce-https-node-token',
        apiKey: 'enforce-https-bootstrap',
        allowedOrigins: [],
        isMultiNode: true,
        devMode: false,
        publicUrl: PUBLIC,
        trustProxy: true,
      });
      await new Promise<void>((resolve) => fresh.listen(0, '127.0.0.1', resolve));
    });

    after(async () => {
      if (!fresh) return;
      const closed = new Promise((resolve) => fresh.close(resolve));
      fresh.closeAllConnections();
      await closed;
    });

    it('does not loop: nothing is redirected and lab health says why, until the header is seen', async () => {
      // What such a proxy forwards: no X-Forwarded-Proto, so every request looks plain.
      const page = await request(fresh).get('/xenon/api/v1/auth/sso/options?org=x');
      expect(page.status).to.equal(200);
      expect(page.headers.location).to.equal(undefined);
      const health = await request(fresh).get('/xenon/api/v1/lab/health').set(key);
      expect(health.status).to.equal(200);
      expect(health.body.proxy.warning).to.match(/X-Forwarded-Proto/);
      expect(health.body.proxy.forwardedProtoSeen).to.equal(false);

      // The proxy is fixed: from the first request that carries it, plain HTTP is acted on.
      await request(fresh)
        .get('/xenon/api/v1/auth/sso/options?org=x')
        .set('X-Forwarded-Proto', 'https')
        .expect(200);
      const plain = await request(fresh)
        .get('/xenon/api/v1/me?a=1')
        .set('X-Forwarded-Proto', 'http');
      expect(plain.status).to.equal(308);
      expect(plain.headers.location).to.equal(`${PUBLIC}/xenon/api/v1/me?a=1`);
      const after = await request(fresh)
        .get('/xenon/api/v1/lab/health')
        .set(key)
        .set('X-Forwarded-Proto', 'https');
      expect(after.body.proxy).to.deep.include({ forwardedProtoSeen: true, warning: null });
    });
  });
});
