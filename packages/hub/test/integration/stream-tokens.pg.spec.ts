/**
 * Signed stream tokens on the real Hub (ADR-0015): minting, opening a viewer with `?token=`, view
 * only (input refused even for the creator of a leased session), expiry, a wrong signature,
 * another organisation, revocation of what a token stands on, share links, and the in-band
 * `{type: 'auth'}` upgrade a key-mode dashboard uses to take control. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { StreamTokens } from '../../src/auth/StreamTokens';
import type { UserService } from '../../src/auth/UserService';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import type { FakeStream } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ORG_B = 'org_b';
const BOOTSTRAP_KEY = 'stream-token-bootstrap-key';
const SECRET = 'stream-token-test-secret-0123456789abcdef';
const PASSWORD = 'stream token test password';
const LEASE_CHECK_TTL_MS = 2_000;
const KEY = 0x02;
const MINT = '/xenon/api/v1/stream-tokens';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

  send(message: object) {
    this.socket.send(JSON.stringify(message));
  }

  touch(a: number, x: number, y: number) {
    this.send({ t: 'touch', a, x, y });
  }

  async until(check: () => boolean, ms = 4_000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out waiting for the viewer');
      await sleep(20);
    }
  }
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Stream tokens (real Hub, real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let node: FakeNode;
    let nodeB: FakeNode;
    let keys: ApiKeyService;
    let users: UserService;
    let base: string;
    let port: number;
    let heartbeat: NodeJS.Timeout | undefined;
    let n = 0;
    const viewers: Viewer[] = [];
    const tokens = new StreamTokens([SECRET]);

    const header = (key: string) => ({ 'X-Xenon-API-Key': key });
    async function mintKey(role: string, orgId = ORG, scopes: any = 'all') {
      const account = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `${role} account ${++n}`, role, createdBy: 'test' },
      });
      const { key, record } = await keys.create({
        orgId,
        owner: { type: 'service_account', id: account.id },
        name: `${role} key ${n}`,
        scopes,
      });
      return { key, id: record.id, accountId: account.id };
    }
    const mintToken = (headers: Record<string, string>, body: object) =>
      request(server).post(MINT).set(headers).send(body);
    const tokenFor = async (key: string, body: object = { target: 'screen', udid: 'pixel' }) =>
      (await mintToken(header(key), body).expect(201)).body.token as string;

    const screenUrl = (token: string, extra = '', udid = 'pixel') =>
      `${base}/xenon/api/v1/devices/${udid}/screen?token=${encodeURIComponent(token)}${extra}`;
    const watch = (url: string, headers: Record<string, string> = {}) => {
      const v = new Viewer(url, headers);
      viewers.push(v);
      return v;
    };
    const statusOf = (v: Viewer) => v.opened.then(() => 'open').catch((e) => e.message);
    const stream = async (on = node): Promise<FakeStream> => {
      for (let i = 0; i < 250 && on.streams.size === 0; i++) await sleep(20);
      const [only] = [...on.streams.values()];
      if (!only) throw new Error('the Node never opened a stream');
      return only;
    };
    async function session(key: string, udid = 'pixel'): Promise<string> {
      const res = await request(server)
        .post('/xenon/api/v1/sessions')
        .set(header(key))
        .send({ capabilities: { platformName: 'Android', 'appium:udid': udid }, waitMs: 5_000 })
        .expect(201);
      return res.body.sessionId;
    }
    const end = (sessionId: string) =>
      request(server).delete(`/xenon/api/v1/sessions/${sessionId}`).set(header(BOOTSTRAP_KEY));
    async function person(role: string) {
      const u = await users.createUser({
        email: `p${++n}@example.com`,
        name: `Person ${n}`,
        password: PASSWORD,
      });
      await users.addMembership(u.id, ORG, role as any);
      const res = await request(server)
        .post('/xenon/api/v1/auth/login')
        .send({ email: u.email, password: PASSWORD })
        .expect(200);
      const cookie = String(res.headers['set-cookie'][0]).split(';')[0];
      return { user: u, headers: { Cookie: cookie, 'X-Xenon-CSRF': res.body.csrfToken } };
    }
    const closedWithin = (v: Viewer, ms: number) =>
      Promise.race([v.closed, sleep(ms).then(() => null)]);

    before(async () => {
      testDb = createTestDb('stream_tokens_test');
      db = testDb.db;
      keys = new ApiKeyService(db);
      await db.organization.create({ data: { id: ORG_B, name: 'Org B', slug: 'org-b' } });
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: BOOTSTRAP_KEY,
        allowedOrigins: [],
        devMode: false,
        streamTokenSecrets: [SECRET],
      });
      users = (server as any).userService;
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
      base = `ws://127.0.0.1:${port}`;
      node = new FakeNode(`${base}/ws/nodes`);
      await node.connect({ name: 'mac-1', enrollmentToken: 'enroll-me' });
      nodeB = new FakeNode(`${base}/ws/nodes`);
      await nodeB.connect({ name: 'mac-b', enrollmentToken: 'enroll-me' });
      heartbeat = setInterval(() => {
        node.heartbeat();
        nodeB.heartbeat();
      }, 2_000);
      node.inventory([{ udid: 'pixel', platform: 'android' }]);
      for (let i = 0; i < 100 && (await db.device.count()) < 1; i++) await sleep(20);
      // Node B and its device belong to organisation B (devices inherit their Node's).
      await db.node.update({ where: { id: nodeB.nodeId }, data: { organizationId: ORG_B } });
      nodeB.inventory([{ udid: 'pixel-b', platform: 'android' }]);
      for (
        let i = 0;
        i < 100 && (await db.device.count({ where: { organizationId: ORG_B } })) < 1;
        i++
      ) {
        await sleep(20);
      }
    });

    after(async () => {
      if (heartbeat) clearInterval(heartbeat);
      for (const v of viewers.splice(0)) v.socket.terminate();
      await node?.crash();
      await nodeB?.crash();
      if (server) {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await closed;
      }
      if (testDb) await testDb.drop();
    });

    afterEach(async () => {
      for (const v of viewers.splice(0)) v.socket.terminate();
      // Let the relay close idle streams before the next test counts them.
      for (let i = 0; i < 100 && (node.streams.size > 0 || nodeB.streams.size > 0); i++) {
        await sleep(50);
      }
    });

    describe('minting', () => {
      it('mints an own token for a device of the caller’s organisation', async () => {
        const { key } = await mintKey('viewer');
        const res = await mintToken(header(key), { target: 'screen', udid: 'pixel' }).expect(201);
        expect(res.headers['cache-control']).to.equal('no-store');
        expect(res.body).to.include({ target: 'screen', share: false });
        expect(res.body.token).to.match(/^xst1\./);
        expect(res.body).to.not.have.property('url');
        const ttl = Date.parse(res.body.expiresAt) - Date.now();
        expect(ttl).to.be.within(50_000, 61_000);
      });

      it('answers 404 for another organisation’s device, like an unknown one', async () => {
        const { key } = await mintKey('org_admin', ORG_B);
        const foreign = await mintToken(header(key), { target: 'screen', udid: 'pixel' });
        const unknown = await mintToken(header(key), { target: 'screen', udid: 'no-such-device' });
        expect(foreign.status).to.equal(404);
        expect(foreign.body).to.deep.equal(unknown.body);
        await mintToken(header(key), { target: 'screen', udid: 'pixel-b' }).expect(201);
      });

      it('cannot mint a token with a token, on the query or as a bearer', async () => {
        const { key } = await mintKey('engineer');
        const body = { target: 'screen', udid: 'pixel' };
        const token = (await mintToken(header(key), body).expect(201)).body.token as string;
        await request(server).post(`${MINT}?token=${token}`).send(body).expect(401);
        await request(server)
          .post(MINT)
          .set('Authorization', `Bearer ${token}`)
          .send(body)
          .expect(401);
      });

      it('needs streams:share for a link and refuses the retired legacy targets', async () => {
        const viewer = await mintKey('viewer');
        const engineer = await mintKey('engineer');
        const share = { target: 'screen', udid: 'pixel', share: true };
        expect((await mintToken(header(viewer.key), share).expect(403)).body.permission).to.equal(
          'streams:share',
        );
        const link = (await mintToken(header(engineer.key), share).expect(201)).body;
        expect(link.url).to.equal(`/xenon/#/watch/${link.token}`);
        // On the audit trail, without the token.
        const shared = await db.auditEvent.findFirst({
          where: { action: 'stream.share', actorId: engineer.accountId },
        });
        expect(shared, 'stream.share audit record').to.not.equal(null);
        expect(
          JSON.stringify(shared, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
        ).to.not.include(link.token);
        const ttl = Date.parse(link.expiresAt) - Date.now();
        expect(ttl).to.be.within(3_590_000, 3_601_000);
        // The legacy targets are retired: refused for everyone, platform admins included.
        for (const key of [engineer.key, BOOTSTRAP_KEY]) {
          for (const body of [
            { target: 'control', udid: 'pixel' },
            { target: 'video', sessionId: 's1' },
          ]) {
            const res = await mintToken(header(key), body).expect(400);
            expect(res.body.error).to.equal("target must be 'screen'");
          }
        }
      });

      it('never mints a token that outlives the key minting it', async () => {
        const account = await db.serviceAccount.create({
          data: { organizationId: ORG, name: `expiring ${++n}`, role: 'engineer', createdBy: 't' },
        });
        const { key } = await keys.create({
          orgId: ORG,
          owner: { type: 'service_account', id: account.id },
          name: 'expiring',
          scopes: 'all',
          expiresAt: new Date(Date.now() + 30_000),
        });
        const link = await mintToken(header(key), {
          target: 'screen',
          udid: 'pixel',
          share: true,
          ttlSeconds: 3_600,
        }).expect(201);
        expect(Date.parse(link.body.expiresAt) - Date.now()).to.be.below(30_000);
        const own = await mintToken(header(key), { target: 'screen', udid: 'pixel' }).expect(201);
        expect(Date.parse(own.body.expiresAt) - Date.now()).to.be.below(30_000);
      });

      it('checks the share lifetime and the body', async () => {
        const { key } = await mintKey('engineer');
        for (const body of [
          { target: 'screen', udid: 'pixel', share: true, ttlSeconds: 59 },
          { target: 'screen', udid: 'pixel', share: true, ttlSeconds: 86_401 },
          { target: 'screen', udid: 'pixel', share: true, ttlSeconds: 1.5 },
          { target: 'screen', udid: 'pixel', ttlSeconds: 600 },
          { target: 'screen', udid: 'pixel', share: 'yes' },
          { target: 'screen' },
          { target: 'nope', udid: 'pixel' },
        ]) {
          await mintToken(header(key), body).expect(400);
        }
        const day = await mintToken(header(key), {
          target: 'screen',
          udid: 'pixel',
          share: true,
          ttlSeconds: 86_400,
        }).expect(201);
        expect(Date.parse(day.body.expiresAt) - Date.now()).to.be.above(86_000_000);
      });
    });

    describe('viewing', () => {
      it('opens a viewer with a token, with no credential beside it', async () => {
        const { key } = await mintKey('viewer');
        const v = watch(screenUrl(await tokenFor(key)));
        await v.opened;
        const media = await stream();
        await v.until(() => v.messages.some((m) => m.type === 'meta'));
        media.frame(KEY, 1, [0, 0, 0, 1, 0x65]);
        await v.until(() => v.frames.length > 0);
        expect(v.messages.find((m) => m.type === 'status').control).to.equal(false);
      });

      it('opens one viewer per own token; a share link opens again', async () => {
        const engineer = await mintKey('engineer');
        const token = await tokenFor(engineer.key);
        expect(await statusOf(watch(screenUrl(token)))).to.equal('open');
        expect(await statusOf(watch(screenUrl(token)))).to.equal('401');
        const link = (
          await mintToken(header(engineer.key), {
            target: 'screen',
            udid: 'pixel',
            share: true,
          }).expect(201)
        ).body.token;
        expect(await statusOf(watch(screenUrl(link)))).to.equal('open');
        expect(await statusOf(watch(screenUrl(link)))).to.equal('open');
      });

      // A browser cannot read the status of a refused upgrade, so a share link could not tell an
      // offline device from a dead link: it is told by a close code once the token is accepted.
      it('tells a token viewer its Node is offline, and still refuses a bad token', async () => {
        const { key } = await mintKey('engineer');
        const link = await tokenFor(key, { target: 'screen', udid: 'pixel', share: true });
        await node.disconnect();
        // A real Node drops its streams with its Hub connection; the fake one only remembers them.
        node.streams.clear();
        try {
          const v = watch(screenUrl(link));
          expect(await statusOf(v)).to.equal('open');
          expect(await v.closed).to.deep.equal({ code: 4409, reason: 'Node offline' });
          expect(await statusOf(watch(screenUrl(`${link}x`)))).to.equal('401');
        } finally {
          await node.reconnect('mac-1');
          node.inventory([{ udid: 'pixel', platform: 'android' }]);
        }
      });

      it('is view only: the creator of the leased session cannot send input with a token', async () => {
        const engineer = await mintKey('engineer');
        const id = await session(engineer.key);
        try {
          const v = watch(screenUrl(await tokenFor(engineer.key), `&session=${id}`));
          await v.opened;
          const media = await stream();
          await v.until(() => v.messages.some((m) => m.type === 'meta'));
          expect(v.messages.find((m) => m.type === 'status').control).to.equal(false);
          v.touch(0, 10, 10);
          v.send({ t: 'text', s: 'hello' });
          await v.until(() => v.messages.some((m) => m.type === 'error'));
          expect(v.messages.find((m) => m.type === 'error').message).to.match(/Read-only/);
          // Past a lease re-check too: still nothing reaches the Node.
          await sleep(LEASE_CHECK_TTL_MS + 300);
          v.touch(1, 10, 10);
          await sleep(200);
          expect(media.inputs).to.have.length(0);
          expect(v.socket.readyState).to.equal(WebSocket.OPEN);
        } finally {
          await end(id);
        }
      });

      it('refuses an expired token, a wrong signature and a token for another device', async () => {
        const { key, id: keyId, accountId } = await mintKey('viewer');
        const device = await db.device.findFirst({ where: { udid: 'pixel', organizationId: ORG } });
        const p = { orgId: ORG, actor: { type: 'service_account' as const, id: accountId } };
        const grant = {
          target: 'screen' as const,
          deviceId: device.id,
          udid: 'pixel',
          use: 'own' as const,
        };
        const via = { kind: 'key' as const, keyId };
        // The same signing key as the Hub, so only expiry differs.
        const fresh = tokens.mint(p, via, grant, 60_000).token;
        expect(await statusOf(watch(screenUrl(fresh)))).to.equal('open');
        const expired = tokens.mint(p, via, grant, -1).token;
        expect(await statusOf(watch(screenUrl(expired)))).to.equal('401');
        const forged = new StreamTokens(['another-secret-of-at-least-32-chars!!']).mint(
          p,
          via,
          grant,
          60_000,
        ).token;
        expect(await statusOf(watch(screenUrl(forged)))).to.equal('401');
        const flipped = fresh.slice(0, -2) + (fresh.endsWith('AA') ? 'BB' : 'AA');
        expect(await statusOf(watch(screenUrl(flipped)))).to.equal('401');
        // On another device's path it is no credential at all.
        expect(await statusOf(watch(screenUrl(await tokenFor(key), '', 'other')))).to.equal('401');
        // Never on a REST route.
        await request(server).get(`/xenon/api/v1/devices?token=${fresh}`).expect(401);
      });

      it('is bound to its organisation: a token naming another organisation’s device never opens it', async () => {
        const b = await mintKey('org_admin', ORG_B);
        const openedOnA = () =>
          node.commands.filter((c) => c.command_type === 'stream.open').length;
        const before = openedOnA();
        const deviceA = await db.device.findFirst({
          where: { udid: 'pixel', organizationId: ORG },
        });
        // Organisation B's key, a token claiming organisation A and A's device: refused.
        const crossed = tokens.mint(
          { orgId: ORG, actor: { type: 'service_account', id: b.accountId } },
          { kind: 'key', keyId: b.id },
          { target: 'screen', deviceId: deviceA.id, udid: 'pixel', use: 'own' },
          60_000,
        ).token;
        expect(await statusOf(watch(screenUrl(crossed)))).to.equal('401');
        // B's own token, presented on A's udid: unknown in B's organisation.
        const ofB = tokens.mint(
          { orgId: ORG_B, actor: { type: 'service_account', id: b.accountId } },
          { kind: 'key', keyId: b.id },
          { target: 'screen', deviceId: deviceA.id, udid: 'pixel', use: 'own' },
          60_000,
        ).token;
        expect(await statusOf(watch(screenUrl(ofB)))).to.equal('404');
        // B's real token for its own device opens it, on B's Node.
        const own = watch(
          screenUrl(await tokenFor(b.key, { target: 'screen', udid: 'pixel-b' }), '', 'pixel-b'),
        );
        await own.opened;
        await stream(nodeB);
        expect(openedOnA(), "A's Node was asked to stream").to.equal(before);
      });

      it('closes an open viewer within a re-check once the minting key is revoked', async () => {
        const watcher = await mintKey('viewer');
        const v = watch(screenUrl(await tokenFor(watcher.key)));
        await v.opened;
        await stream();
        await v.until(() => v.messages.some((m) => m.type === 'meta'));
        // An own token outlives its minute while open: wait past a re-check first.
        await sleep(LEASE_CHECK_TTL_MS + 300);
        expect(v.socket.readyState).to.equal(WebSocket.OPEN);
        expect(await keys.revoke(ORG, watcher.id)).to.equal(true);
        const closed = await closedWithin(v, LEASE_CHECK_TTL_MS + 1_000);
        expect(closed, 'socket still open').to.not.equal(null);
        expect(closed!.code).to.equal(4401);
      });

      it('closes a share-link viewer at its expiry', async () => {
        const engineer = await mintKey('engineer');
        const device = await db.device.findFirst({ where: { udid: 'pixel', organizationId: ORG } });
        const link = tokens.mint(
          { orgId: ORG, actor: { type: 'service_account', id: engineer.accountId } },
          { kind: 'key', keyId: engineer.id },
          { target: 'screen', deviceId: device.id, udid: 'pixel', use: 'share' },
          1_500,
        ).token;
        const v = watch(screenUrl(link));
        await v.opened;
        const closed = await closedWithin(v, 1_500 + LEASE_CHECK_TTL_MS + 1_000);
        expect(closed, 'socket still open').to.not.equal(null);
        expect(closed!.code).to.equal(4401);
      });
    });

    describe('share links of a signed-in person', () => {
      it('outlive signing out, and end when the person leaves the organisation', async () => {
        const { user, headers } = await person('engineer');
        const link = (
          await mintToken(headers, { target: 'screen', udid: 'pixel', share: true }).expect(201)
        ).body;
        await request(server).post('/xenon/api/v1/auth/logout').set(headers).expect(204);
        // Anyone with the link watches, with no account.
        const v = watch(screenUrl(link.token));
        await v.opened;
        await v.until(() => v.messages.some((m) => m.type === 'status'));
        await db.membership.delete({
          where: { userId_organizationId: { userId: user.id, organizationId: ORG } },
        });
        const closed = await closedWithin(v, LEASE_CHECK_TTL_MS + 1_000);
        expect(closed, 'socket still open').to.not.equal(null);
        expect(closed!.code).to.equal(4401);
        expect(await statusOf(watch(screenUrl(link.token)))).to.equal('401');
      });

      it('end when the person changes their password', async () => {
        const { user, headers } = await person('engineer');
        const link = (
          await mintToken(headers, { target: 'screen', udid: 'pixel', share: true }).expect(201)
        ).body;
        expect(await statusOf(watch(screenUrl(link.token)))).to.equal('open');
        await sleep(5);
        await db.user.update({ where: { id: user.id }, data: { passwordChangedAt: new Date() } });
        expect(await statusOf(watch(screenUrl(link.token)))).to.equal('401');
      });
    });

    describe('control in key mode: {type: "auth"} over the socket', () => {
      it('upgrades an own-token viewer to its key, which can then control its session', async () => {
        const engineer = await mintKey('engineer');
        const id = await session(engineer.key);
        try {
          const v = watch(screenUrl(await tokenFor(engineer.key), `&session=${id}`));
          await v.opened;
          const media = await stream();
          await v.until(() => v.messages.some((m) => m.type === 'meta'));
          v.send({ type: 'auth', key: engineer.key });
          await v.until(() => v.messages.some((m) => m.type === 'status' && m.control === true));
          v.touch(0, 4, 4);
          for (let i = 0; i < 100 && media.inputs.length < 1; i++) await sleep(20);
          expect(media.inputs.map((x) => x.event)).to.deep.equal([
            { kind: 'touch', action: 'down', x: 4, y: 4 },
          ]);
          // From now on the key is what is re-checked: revoking it closes the viewer.
          await keys.revoke(ORG, engineer.id);
          const closed = await closedWithin(v, LEASE_CHECK_TTL_MS + 1_000);
          expect(closed!.code).to.equal(4401);
        } finally {
          await end(id);
        }
      });

      it("refuses someone else's key, and any key on a share-link viewer", async () => {
        const engineer = await mintKey('engineer');
        const other = await mintKey('engineer');
        const v = watch(screenUrl(await tokenFor(engineer.key)));
        await v.opened;
        v.send({ type: 'auth', key: other.key });
        expect((await closedWithin(v, 3_000))!.code).to.equal(4401);

        const link = (
          await mintToken(header(engineer.key), {
            target: 'screen',
            udid: 'pixel',
            share: true,
          }).expect(201)
        ).body.token;
        const s = watch(screenUrl(link));
        await s.opened;
        s.send({ type: 'auth', key: engineer.key });
        expect((await closedWithin(s, 3_000))!.code).to.equal(4401);
      });
    });
  },
);
