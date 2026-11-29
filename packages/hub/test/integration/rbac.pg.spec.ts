/**
 * Roles on the real Hub: v1 sessions and devices, reservations, device maintenance, the WebDriver
 * endpoint and live screens. Keys are minted for service accounts with each role; a fake Node
 * provides the devices. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import type { FakeStream } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ORG_B = 'org_b';
const BOOTSTRAP_KEY = 'rbac-bootstrap-key';
/** The Hub's default re-check interval for a viewer's credential and lease. */
const LEASE_CHECK_TTL_MS = 2_000;
const KEY = 0x02;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A browser viewer: records text messages, binary frames and how it was closed. */
class Viewer {
  readonly messages: any[] = [];
  readonly frames: Buffer[] = [];
  readonly socket: WebSocket;
  readonly opened: Promise<void>;
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.socket = new WebSocket(url, { headers });
    this.opened = new Promise((resolve, reject) => {
      this.socket.once('open', () => resolve());
      this.socket.once('unexpected-response', (_req, res) =>
        reject(new Error(String(res.statusCode))),
      );
      this.socket.once('error', reject);
    });
    this.opened.catch(() => undefined);
    this.closed = new Promise((resolve) =>
      this.socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })),
    );
    this.socket.on('message', (data, isBinary) => {
      if (isBinary) this.frames.push(data as Buffer);
      else this.messages.push(JSON.parse(data.toString()));
    });
  }

  touch(a: number, x: number, y: number) {
    this.socket.send(JSON.stringify({ t: 'touch', a, x, y }));
  }

  async until(check: () => boolean, ms = 5_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for the viewer');
      await sleep(20);
    }
  }
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Roles and permissions (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let node: FakeNode;
    let keys: ApiKeyService;
    let base: string;
    let heartbeat: NodeJS.Timeout | undefined;
    const viewers: Viewer[] = [];
    const asBootstrap = { 'X-Xenon-API-Key': BOOTSTRAP_KEY };
    const as: Record<'viewer' | 'engineerA' | 'engineerB' | 'admin' | 'otherOrg', any> = {} as any;

    /** A service account with `role` in `orgId`, and a fresh key for it. */
    async function mint(
      role: string,
      orgId = ORG,
      scopes: any = 'all',
    ): Promise<{ key: string; id: string }> {
      const account = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `${role} account`, role, createdBy: 'test' },
      });
      const { key, record } = await keys.create({
        orgId,
        owner: { type: 'service_account', id: account.id },
        name: `${role} key`,
        scopes,
      });
      return { key, id: record.id };
    }
    const header = (key: string) => ({ 'X-Xenon-API-Key': key });

    const watch = (key: string, session?: string, udid = 'pixel'): Viewer => {
      // The key goes in a header: no key is ever read from a URL (ADR-0015).
      const query = session ? `?session=${session}` : '';
      const v = new Viewer(`${base}/xenon/api/v1/devices/${udid}/screen${query}`, header(key));
      viewers.push(v);
      return v;
    };
    const stream = async (): Promise<FakeStream> => {
      for (let i = 0; i < 250 && node.streams.size === 0; i++) await sleep(20);
      const [only] = [...node.streams.values()];
      if (!only) throw new Error('the Node never opened a stream');
      return only;
    };
    /** A v1 session on `udid`, created by the holder of `key`. */
    async function session(key: string, udid = 'pixel'): Promise<string> {
      const res = await request(server)
        .post('/xenon/api/v1/sessions')
        .set(header(key))
        .send({ capabilities: { platformName: 'Android', 'appium:udid': udid }, waitMs: 5_000 })
        .expect(201);
      return res.body.sessionId;
    }
    const end = (sessionId: string) =>
      request(server).delete(`/xenon/api/v1/sessions/${sessionId}`).set(asBootstrap);

    before(async () => {
      testDb = createTestDb('rbac_test');
      db = testDb.db;
      keys = new ApiKeyService(db);
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-b' } });
      as.viewer = header((await mint('viewer')).key);
      as.engineerA = header((await mint('engineer')).key);
      as.engineerB = header((await mint('engineer')).key);
      as.admin = header((await mint('org_admin')).key);
      as.otherOrg = header((await mint('org_admin', ORG_B)).key);

      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: BOOTSTRAP_KEY,
        allowedOrigins: [],
        isMultiNode: true,
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      base = `ws://127.0.0.1:${port}`;
      node = new FakeNode(`${base}/ws/nodes`);
      await node.connect({ name: 'mac-1', enrollmentToken: 'enroll-me' });
      // The Hub drops a Node that is silent for 15 s; this suite runs longer than that.
      heartbeat = setInterval(() => node.heartbeat(), 2_000);
      node.inventory([
        { udid: 'pixel', platform: 'android' },
        { udid: 'pixel-2', platform: 'android' },
      ]);
      for (let i = 0; i < 100 && (await db.device.count()) < 2; i++) await sleep(20);
    });

    after(async () => {
      if (heartbeat) clearInterval(heartbeat);
      for (const v of viewers.splice(0)) v.socket.terminate();
      await node?.crash();
      if (server) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      if (testDb) await testDb.drop();
    });

    afterEach(() => {
      for (const v of viewers.splice(0)) v.socket.terminate();
    });

    const key = (h: Record<string, string>) => h['X-Xenon-API-Key'];

    describe('REST', () => {
      it('lets a viewer read devices and sessions but not create, renew or end them', async () => {
        await request(server).get('/xenon/api/v1/devices').set(as.viewer).expect(200);
        const refused = await request(server)
          .post('/xenon/api/v1/sessions')
          .set(as.viewer)
          .send({ capabilities: { platformName: 'Android' } })
          .expect(403);
        expect(refused.body).to.deep.equal({ error: 'Forbidden', permission: 'sessions:create' });

        const id = await session(key(as.engineerA));
        await request(server).get(`/xenon/api/v1/sessions/${id}`).set(as.viewer).expect(200);
        const renew = await request(server)
          .post(`/xenon/api/v1/sessions/${id}/renew`)
          .set(as.viewer)
          .send({})
          .expect(403);
        expect(renew.body.permission).to.equal('sessions:create');
        const del = await request(server)
          .delete(`/xenon/api/v1/sessions/${id}`)
          .set(as.viewer)
          .expect(403);
        expect(del.body.permission).to.equal('sessions:create');
        // Another organisation's session stays unknown to it.
        await request(server).get(`/xenon/api/v1/sessions/${id}`).set(as.otherOrg).expect(404);
        await request(server).delete(`/xenon/api/v1/sessions/${id}`).set(as.engineerA).expect(204);
      });

      it('lets a viewer list reservations; reserving and releasing need reservations:own', async () => {
        const reserve = (h: any) =>
          request(server)
            .post('/xenon/api/reservation/pixel/reserve')
            .set(h)
            .send({ reservedBy: 'someone', duration: 60_000 });
        const refused = await reserve(as.viewer).expect(403);
        expect(refused.body).to.deep.equal({ error: 'Forbidden', permission: 'reservations:own' });
        await request(server).get('/xenon/api/reservation').set(as.viewer).expect(200);
        await request(server)
          .post('/xenon/api/reservation/pixel/release')
          .set(as.viewer)
          .send({})
          .expect(403);

        await reserve(as.engineerA).expect(200);
        await request(server).get('/xenon/api/reservation').set(as.engineerA).expect(200);
        await request(server)
          .post('/xenon/api/reservation/pixel/release')
          .set(as.engineerA)
          .send({})
          .expect(200);
      });

      it('lets a viewer read tags; block, quarantine and tag changes need devices:maintain', async () => {
        const { id } = await db.device.findFirst({ where: { udid: 'pixel' } });
        const devices = '/xenon/api/v1/devices';
        for (const who of [as.viewer, as.engineerA]) {
          const res = await request(server)
            .post(`${devices}/${id}/block`)
            .set(who)
            .send({})
            .expect(403);
          expect(res.body).to.deep.equal({ error: 'Forbidden', permission: 'devices:maintain' });
          await request(server)
            .post(`${devices}/${id}/quarantine`)
            .set(who)
            .send({ reason: 'x' })
            .expect(403);
          await request(server).post(`${devices}/${id}/unblock`).set(who).send({}).expect(403);
          await request(server).post(`${devices}/${id}/unquarantine`).set(who).send({}).expect(403);
          await request(server)
            .put(`${devices}/${id}/tags`)
            .set(who)
            .send({ tags: ['x'] })
            .expect(403);
          await request(server).get(`${devices}/${id}/tags`).set(who).expect(200);
        }
        await request(server).post(`${devices}/${id}/block`).set(as.admin).send({}).expect(200);
        await request(server).post(`${devices}/${id}/unblock`).set(as.admin).send({}).expect(200);
        await request(server)
          .put(`${devices}/${id}/tags`)
          .set(as.admin)
          .send({ tags: ['lab'] })
          .expect(200);
        await request(server).get(`${devices}/${id}/tags`).set(as.admin).expect(200);
      });
    });

    describe('WebDriver', () => {
      const ANDROID_2 = {
        capabilities: {
          alwaysMatch: { platformName: 'Android', 'appium:udid': 'pixel-2' },
          firstMatch: [{}],
        },
      };

      it('refuses a new session from a viewer', async () => {
        const res = await request(server)
          .post('/wd/hub/session')
          .set(as.viewer)
          .send(ANDROID_2)
          .expect(403);
        expect(res.body.value.error).to.equal('unknown error');
        expect(res.body.value.message).to.match(/sessions:create/);
      });

      it('re-checks the caller on every command: other org 404, viewer 403, revoked key 401', async () => {
        const engineer = await mint('engineer');
        const created = await request(server)
          .post('/wd/hub/session')
          .set(header(engineer.key))
          .send(ANDROID_2)
          .expect(200);
        const id = created.body.value.sessionId;
        try {
          await request(server)
            .get(`/wd/hub/session/${id}/source`)
            .set(header(engineer.key))
            .expect(200);
          await request(server).get(`/wd/hub/session/${id}/source`).set(as.otherOrg).expect(404);
          await request(server).get(`/wd/hub/session/${id}/source`).set(as.viewer).expect(403);

          expect(await keys.revoke(ORG, engineer.id)).to.equal(true);
          await request(server)
            .get(`/wd/hub/session/${id}/source`)
            .set(header(engineer.key))
            .expect(401);
        } finally {
          await request(server).delete(`/wd/hub/session/${id}`).set(asBootstrap).expect(200);
        }
      });
    });

    describe('Session ownership (security gap 15)', () => {
      const OWNED = { error: 'session belongs to another user' };

      it("refuses engineer B renewing or ending engineer A's v1 session", async () => {
        const id = await session(key(as.engineerA));
        try {
          // Watching stays open to the organisation.
          await request(server).get(`/xenon/api/v1/sessions/${id}`).set(as.viewer).expect(200);
          await request(server).get(`/xenon/api/v1/sessions/${id}`).set(as.engineerB).expect(200);
          const renew = await request(server)
            .post(`/xenon/api/v1/sessions/${id}/renew`)
            .set(as.engineerB)
            .send({})
            .expect(403);
          expect(renew.body).to.deep.equal(OWNED);
          const del = await request(server)
            .delete(`/xenon/api/v1/sessions/${id}`)
            .set(as.engineerB)
            .expect(403);
          expect(del.body).to.deep.equal(OWNED);
          const still = await request(server)
            .get(`/xenon/api/v1/sessions/${id}`)
            .set(as.engineerA)
            .expect(200);
          expect(still.body.status).to.equal('ALLOCATED');
          // Unknown and other-organisation sessions answer 404 before ownership is considered.
          await request(server)
            .post('/xenon/api/v1/sessions/not-a-session/renew')
            .set(as.engineerB)
            .send({})
            .expect(404);
          await request(server).delete(`/xenon/api/v1/sessions/${id}`).set(as.otherOrg).expect(404);

          await request(server)
            .post(`/xenon/api/v1/sessions/${id}/renew`)
            .set(as.engineerA)
            .send({})
            .expect(200);
          await request(server)
            .post(`/xenon/api/v1/sessions/${id}/renew`)
            .set(as.admin)
            .send({})
            .expect(200);
          await request(server)
            .post(`/xenon/api/v1/sessions/${id}/renew`)
            .set(asBootstrap)
            .send({})
            .expect(200);
          await request(server).delete(`/xenon/api/v1/sessions/${id}`).set(as.admin).expect(204);
        } finally {
          await end(id);
        }
      });

      it("refuses engineer B sending commands to engineer A's WebDriver session", async () => {
        const created = await request(server)
          .post('/wd/hub/session')
          .set(as.engineerA)
          .send({
            capabilities: {
              alwaysMatch: { platformName: 'Android', 'appium:udid': 'pixel-2' },
              firstMatch: [{}],
            },
          })
          .expect(200);
        const id = created.body.value.sessionId;
        try {
          const cmd = await request(server)
            .get(`/wd/hub/session/${id}/source`)
            .set(as.engineerB)
            .expect(403);
          expect(cmd.body.value.message).to.equal(OWNED.error);
          const del = await request(server)
            .delete(`/wd/hub/session/${id}`)
            .set(as.engineerB)
            .expect(403);
          expect(del.body.value.message).to.equal(OWNED.error);
          // The session is still A's and alive.
          await request(server).get(`/wd/hub/session/${id}/source`).set(as.engineerA).expect(200);
          await request(server).get(`/wd/hub/session/${id}/source`).set(as.admin).expect(200);
          await request(server).get(`/wd/hub/session/${id}/source`).set(asBootstrap).expect(200);
        } finally {
          await request(server).delete(`/wd/hub/session/${id}`).set(as.admin).expect(200);
        }
      });
    });

    describe('Streams', () => {
      it("never opens another organisation's device", async () => {
        expect(await watch(key(as.otherOrg)).opened.catch((e) => e.message)).to.equal('404');
      });

      it('lets a viewer watch but not control, even naming a live session', async () => {
        const id = await session(key(as.engineerA));
        try {
          const v = watch(key(as.viewer), id);
          await v.opened;
          const media = await stream();
          await v.until(() => v.messages.some((m) => m.type === 'meta'));
          v.touch(0, 10, 10);
          await v.until(() => v.messages.some((m) => m.type === 'error'));
          expect(v.messages.find((m) => m.type === 'error').message).to.match(/Read-only/);
          // Still connected, still getting video.
          media.frame(KEY, 1, [0, 0, 0, 1, 0x65]);
          await v.until(() => v.frames.length > 0);
          await sleep(100);
          expect(media.inputs).to.have.length(0);
          expect(v.socket.readyState).to.equal(WebSocket.OPEN);
        } finally {
          await end(id);
        }
      });

      it("stops engineer A controlling engineer B's session; B and an org admin can", async () => {
        const id = await session(key(as.engineerB));
        try {
          const a = watch(key(as.engineerA), id);
          await a.opened;
          const media = await stream();
          await a.until(() => a.messages.some((m) => m.type === 'meta'));
          a.touch(0, 1, 1);
          await a.until(() => a.messages.some((m) => m.type === 'error'));
          expect(a.messages.find((m) => m.type === 'error').message).to.match(/Read-only/);
          await sleep(100);
          expect(media.inputs).to.have.length(0);

          const b = watch(key(as.engineerB), id);
          await b.until(() => b.messages.some((m) => m.type === 'meta'));
          b.touch(0, 2, 2);
          for (let i = 0; i < 100 && media.inputs.length < 1; i++) await sleep(20);
          expect(media.inputs.map((i) => i.event)).to.deep.equal([
            { kind: 'touch', action: 'down', x: 2, y: 2 },
          ]);

          const admin = watch(key(as.admin), id);
          await admin.until(() => admin.messages.some((m) => m.type === 'meta'));
          admin.touch(0, 3, 3);
          for (let i = 0; i < 100 && media.inputs.length < 2; i++) await sleep(20);
          expect(media.inputs.map((i) => i.event)).to.deep.equal([
            { kind: 'touch', action: 'down', x: 2, y: 2 },
            { kind: 'touch', action: 'down', x: 3, y: 3 },
          ]);
          expect(admin.messages.some((m) => m.type === 'error')).to.equal(false);
        } finally {
          await end(id);
        }
      });

      it('closes a viewer within the re-check interval once its key is revoked', async () => {
        const watcher = await mint('viewer');
        const v = watch(watcher.key);
        await v.opened;
        await stream();
        await v.until(() => v.messages.some((m) => m.type === 'meta'));
        expect(await keys.revoke(ORG, watcher.id)).to.equal(true);
        const revokedAt = Date.now();
        const closed = await Promise.race([
          v.closed,
          sleep(LEASE_CHECK_TTL_MS + 1_000).then(() => null),
        ]);
        expect(closed, 'socket still open').to.not.equal(null);
        expect(closed!.code).to.equal(4401);
        expect(Date.now() - revokedAt).to.be.below(LEASE_CHECK_TTL_MS + 1_000);
      });
    });

    describe("a narrowed org-admin key loses the right to act on others' sessions", () => {
      const NARROW = ['sessions:create', 'devices:read', 'streams:view', 'devices:control'];
      const OWNED = 'session belongs to another user';

      it("v1 renew and DELETE: 403 on a colleague's session, allowed on its own", async () => {
        const narrow = header((await mint('org_admin', ORG, NARROW)).key);
        const theirs = await session(key(as.engineerA));
        try {
          for (const call of [
            request(server).post(`/xenon/api/v1/sessions/${theirs}/renew`).set(narrow).send({}),
            request(server).delete(`/xenon/api/v1/sessions/${theirs}`).set(narrow),
          ]) {
            const res = await call.expect(403);
            expect(res.body).to.deep.equal({ error: OWNED });
          }
          // The full org-admin key still acts on others.
          await request(server)
            .post(`/xenon/api/v1/sessions/${theirs}/renew`)
            .set(as.admin)
            .send({})
            .expect(200);
        } finally {
          await end(theirs);
        }
        const own = await session(key(narrow));
        await request(server)
          .post(`/xenon/api/v1/sessions/${own}/renew`)
          .set(narrow)
          .send({})
          .expect(200);
        await request(server).delete(`/xenon/api/v1/sessions/${own}`).set(narrow).expect(204);
      });

      it("/wd/hub: 403 on a colleague's session, allowed on its own", async () => {
        const narrow = header((await mint('org_admin', ORG, NARROW)).key);
        const caps = {
          capabilities: {
            alwaysMatch: { platformName: 'Android', 'appium:udid': 'pixel-2' },
            firstMatch: [{}],
          },
        };
        const theirs = (
          await request(server).post('/wd/hub/session').set(as.engineerA).send(caps).expect(200)
        ).body.value.sessionId;
        try {
          const res = await request(server)
            .get(`/wd/hub/session/${theirs}/source`)
            .set(narrow)
            .expect(403);
          expect(res.body.value.message).to.equal(OWNED);
          await request(server).get(`/wd/hub/session/${theirs}/source`).set(as.admin).expect(200);
        } finally {
          await request(server).delete(`/wd/hub/session/${theirs}`).set(as.admin).expect(200);
        }
        const own = (
          await request(server).post('/wd/hub/session').set(narrow).send(caps).expect(200)
        ).body.value.sessionId;
        await request(server).get(`/wd/hub/session/${own}/source`).set(narrow).expect(200);
        await request(server).delete(`/wd/hub/session/${own}`).set(narrow).expect(200);
      });

      it("stream input: read-only on a colleague's session, control on its own", async () => {
        const narrow = await mint('org_admin', ORG, NARROW);
        const theirs = await session(key(as.engineerA));
        try {
          const v = watch(narrow.key, theirs);
          await v.opened;
          const media = await stream();
          await v.until(() => v.messages.some((m) => m.type === 'meta'));
          const before = media.inputs.length;
          v.touch(0, 1, 1);
          await v.until(() => v.messages.some((m) => m.type === 'error'));
          expect(v.messages.find((m) => m.type === 'error').message).to.match(/Read-only/);
          await sleep(100);
          expect(media.inputs).to.have.length(before);
        } finally {
          await end(theirs);
        }
        for (const v of viewers.splice(0)) v.socket.terminate();
        for (let i = 0; i < 100 && node.streams.size > 0; i++) await sleep(20);
        const own = await session(narrow.key);
        try {
          const v = watch(narrow.key, own);
          await v.opened;
          const media = await stream();
          await v.until(() => v.messages.some((m) => m.type === 'meta'));
          const before = media.inputs.length;
          v.touch(0, 2, 2);
          for (let i = 0; i < 100 && media.inputs.length <= before; i++) await sleep(20);
          expect(media.inputs.slice(before).map((i) => i.event)).to.deep.equal([
            { kind: 'touch', action: 'down', x: 2, y: 2 },
          ]);
        } finally {
          await end(own);
        }
      });
    });
  },
);
