/**
 * The bookings routes (XEN-132) on the real Hub: status codes and error codes, the CSRF rule for
 * the cookie, `nextBooking` on the device list, the live event a cancel causes, and a reservation
 * refused into a booked window. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { UserService } from '../../src/auth/UserService';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER = 'org_bookings_api_other';
const PASSWORD = 'bookings api password';
const V1 = '/xenon/api/v1';
const MIN = 60_000;
const HOUR = 60 * MIN;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Headers = Record<string, string>;

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Bookings API (real Hub, real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let port: number;
    let node: FakeNode;
    let bootstrap: string;
    let alice: Headers;
    let aliceId: string;
    let bob: Headers;
    let viewer: Headers;
    let elsewhere: Headers;
    let n = 0;

    const call = (method: string, path: string, headers: Headers, body?: object) => {
      const r = (request(server) as any)[method](path).set(headers);
      return body === undefined ? r : r.send(body);
    };

    async function key(
      orgId: string,
      role: string,
    ): Promise<{ headers: Headers; actorId: string }> {
      const sa = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${++n}`, role, createdBy: 'test' },
      });
      const { key } = await new ApiKeyService(db).create({
        orgId,
        owner: { type: 'service_account', id: sa.id },
        name: `key-${n}`,
        scopes: 'all',
      });
      return { headers: { 'X-Xenon-API-Key': key }, actorId: sa.id };
    }

    const idOf = async (udid: string): Promise<string> =>
      (await db.device.findFirst({ where: { udid, organizationId: ORG } })).id;
    const slot = (fromNow: number, length = HOUR) => ({
      startsAt: Date.now() + fromNow,
      endsAt: Date.now() + fromNow + length,
    });

    before(async () => {
      testDb = createTestDb('bookings_api_test');
      db = testDb.db;
      bootstrap = `bootstrap-${randomUUID()}`;
      await db.organization.create({
        data: { id: OTHER, name: 'Other', slug: 'bookings-api-other' },
      });
      ({ headers: alice, actorId: aliceId } = await key(ORG, 'engineer'));
      bob = (await key(ORG, 'engineer')).headers;
      viewer = (await key(ORG, 'viewer')).headers;
      elsewhere = (await key(OTHER, 'engineer')).headers;
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: bootstrap,
        allowedOrigins: [],
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await node.connect({ name: 'mac-bookings', enrollmentToken: 'enroll-me' });
      node.inventory([{ udid: 'p1' }, { udid: 'p2' }, { udid: 'p3' }, { udid: 'p4' }]);
      for (let i = 0; i < 200; i++) {
        if ((await db.device.count({ where: { organizationId: ORG } })) === 4) break;
        await sleep(25);
      }
    });

    after(async () => {
      await node?.crash();
      if (server) await new Promise((resolve) => server.close(resolve));
      if (testDb) await testDb.drop();
    });

    afterEach(async () => {
      await db.deviceBooking.updateMany({
        where: { state: { in: ['scheduled', 'delayed'] } },
        data: { state: 'cancelled' },
      });
      await db.deviceLease.updateMany({
        where: { state: 'ACTIVE', kind: 'RESERVATION' },
        data: { state: 'RELEASED', releasedAt: new Date() },
      });
    });

    it('books a slot (201), reads it and cancels it', async () => {
      const deviceId = await idOf('p1');
      const made = await call('post', `${V1}/bookings`, alice, { deviceId, ...slot(2 * HOUR) });
      expect(made.status, JSON.stringify(made.body)).to.equal(201);
      expect(made.body.warnings).to.deep.equal([]);
      expect(made.body.booking).to.include({ deviceId, udid: 'p1', state: 'scheduled' });
      const id = made.body.booking.id;

      const one = await call('get', `${V1}/bookings/${id}`, viewer).expect(200);
      expect(one.body.booking.id).to.equal(id);
      const range = `from=${Date.now()}&to=${Date.now() + 24 * HOUR}`;
      const listed = await call('get', `${V1}/bookings?${range}&deviceId=${deviceId}`, viewer);
      expect(listed.status).to.equal(200);
      expect(listed.body.bookings.map((b: any) => b.id)).to.deep.equal([id]);
      const mine = await call('get', `${V1}/bookings?${range}&mine=true`, bob).expect(200);
      expect(mine.body.bookings).to.deep.equal([]);

      const gone = await call('delete', `${V1}/bookings/${id}`, alice).expect(200);
      expect(gone.body.booking.state).to.equal('cancelled');
      const again = await call('delete', `${V1}/bookings/${id}`, alice);
      expect(again.status).to.equal(409);
      expect(again.body.error).to.equal('bad_state');
    });

    it('answers each refusal with its status and code', async () => {
      const deviceId = await idOf('p2');
      const ok = await call('post', `${V1}/bookings`, alice, { deviceId, ...slot(2 * HOUR) });
      expect(ok.status).to.equal(201);

      const refused = async (headers: Headers, body: object, status: number, code: string) => {
        const res = await call('post', `${V1}/bookings`, headers, body);
        expect(res.status, JSON.stringify(res.body)).to.equal(status);
        expect(res.body.error).to.equal(code);
        return res;
      };
      const later = slot(5 * HOUR);
      // 400: a slot that ends before it starts, and no body at all.
      await refused(
        alice,
        { deviceId, startsAt: later.endsAt, endsAt: later.startsAt },
        400,
        'bad_request',
      );
      await refused(alice, {}, 400, 'bad_request');
      // 403: a viewer, and the bootstrap key.
      // The permission guard answers a viewer before the service does.
      expect(
        (await call('post', `${V1}/bookings`, viewer, { deviceId, ...later })).status,
      ).to.equal(403);
      await refused({ 'X-Xenon-API-Key': bootstrap }, { deviceId, ...later }, 403, 'not_allowed');
      // 404: another organisation's, and an unknown device.
      await refused(elsewhere, { deviceId, ...later }, 404, 'not_found');
      await refused(alice, { deviceId: 'missing', ...later }, 404, 'not_found');
      // 409: overlapping, busy, too many.
      const over = await refused(
        bob,
        { deviceId, ...slot(2 * HOUR + 30 * MIN) },
        409,
        'overlaps_booking',
      );
      expect(over.body.bookingId).to.equal(ok.body.booking.id);
      expect(over.body).to.include({ own: false, quietMinutes: 15 });
      expect(over.body.message).to.match(/at least 15 minutes after the previous booking ends/);
      const busyId = await idOf('p3');
      await db.device.update({ where: { id: busyId }, data: { lifecycleState: 'LEASED' } });
      await refused(bob, { deviceId: busyId, ...slot(5 * MIN) }, 409, 'busy');
      await db.device.update({ where: { id: busyId }, data: { lifecycleState: 'AVAILABLE' } });
    });

    it('refuses the eleventh upcoming booking of one person', async () => {
      const deviceId = await idOf('p3');
      for (let i = 0; i < 10; i++) {
        await call('post', `${V1}/bookings`, bob, {
          deviceId,
          ...slot(3 * HOUR + i * 2 * HOUR),
        }).expect(201);
      }
      const res = await call('post', `${V1}/bookings`, bob, { deviceId, ...slot(30 * HOUR) });
      expect(res.status).to.equal(409);
      expect(res.body.error).to.equal('too_many_bookings');
    });

    it('refuses another person to cancel (403) and an unknown or foreign booking (404)', async () => {
      const deviceId = await idOf('p1');
      const made = await call('post', `${V1}/bookings`, alice, { deviceId, ...slot(2 * HOUR) });
      const id = made.body.booking.id;
      expect((await call('delete', `${V1}/bookings/${id}`, bob)).status).to.equal(403);
      expect((await call('delete', `${V1}/bookings/${id}`, viewer)).status).to.equal(403);
      expect((await call('get', `${V1}/bookings/${id}`, elsewhere)).status).to.equal(404);
      expect((await call('get', `${V1}/bookings/missing`, alice)).status).to.equal(404);
    });

    it('a range over 31 days or without times is a 400', async () => {
      expect((await call('get', `${V1}/bookings`, alice)).status).to.equal(400);
      const from = Date.now();
      const res = await call(
        'get',
        `${V1}/bookings?from=${from}&to=${from + 40 * 24 * HOUR}`,
        alice,
      );
      expect(res.status).to.equal(400);
      expect(res.body.error).to.equal('bad_request');
    });

    describe('with the cookie', () => {
      it('needs the CSRF header to book or cancel', async () => {
        const u = await new UserService(db).createUser({
          email: 'booker@example.com',
          name: 'Booker',
          password: PASSWORD,
        });
        await new UserService(db).addMembership(u.id, ORG, 'engineer');
        const login = await call(
          'post',
          `${V1}/auth/login`,
          {},
          { email: u.email, password: PASSWORD },
        );
        expect(login.status).to.equal(200);
        const cookie = String(login.headers['set-cookie'][0]).split(';')[0];
        const deviceId = await idOf('p4');
        const body = { deviceId, ...slot(2 * HOUR) };
        const bare = await call('post', `${V1}/bookings`, { Cookie: cookie }, body);
        expect(bare.status).to.equal(403);
        const full = { Cookie: cookie, 'X-Xenon-CSRF': login.body.csrfToken };
        const made = await call('post', `${V1}/bookings`, full, body);
        expect(made.status, JSON.stringify(made.body)).to.equal(201);
        const id = made.body.booking.id;
        expect((await call('delete', `${V1}/bookings/${id}`, { Cookie: cookie })).status).to.equal(
          403,
        );
        expect((await call('delete', `${V1}/bookings/${id}`, full)).status).to.equal(200);
        // Reading needs no header.
        expect((await call('get', `${V1}/bookings/${id}`, { Cookie: cookie })).status).to.equal(
          200,
        );
      });
    });

    it('puts nextBooking on a device when one starts within 24 hours, and null beyond', async () => {
      const soon = await idOf('p1');
      const far = await idOf('p2');
      const made = await call('post', `${V1}/bookings`, alice, {
        deviceId: soon,
        ...slot(3 * HOUR),
      }).expect(201);
      await call('post', `${V1}/bookings`, alice, { deviceId: far, ...slot(3 * 24 * HOUR) }).expect(
        201,
      );
      const list = (await call('get', `${V1}/devices`, bob).expect(200)).body;
      const byUdid = (udid: string) => list.find((d: any) => d.udid === udid);
      expect(byUdid('p1').nextBooking).to.deep.equal({
        id: made.body.booking.id,
        startsAt: made.body.booking.startsAt,
        endsAt: made.body.booking.endsAt,
        bookedBy: made.body.booking.ownerName ?? aliceId,
      });
      expect(byUdid('p2').nextBooking).to.equal(null);
      expect(byUdid('p3').nextBooking).to.equal(null);
    });

    it('streams booking.cancelled to a live-events viewer after a DELETE', async () => {
      const deviceId = await idOf('p1');
      const made = await call('post', `${V1}/bookings`, alice, {
        deviceId,
        ...slot(2 * HOUR),
      }).expect(201);
      const lines: any[] = [];
      const req = http.get(
        { host: '127.0.0.1', port, path: `${V1}/events`, headers: bob },
        (res) => {
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk;
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
              lines.push(JSON.parse(buf.slice(0, nl)));
              buf = buf.slice(nl + 1);
            }
          });
        },
      );
      req.on('error', () => undefined);
      try {
        for (let i = 0; i < 40 && lines.length === 0; i++) await sleep(50);
        expect(lines[0]).to.deep.equal({ type: 'hello' });
        await call('delete', `${V1}/bookings/${made.body.booking.id}`, alice).expect(200);
        for (let i = 0; i < 60 && !lines.some((l) => l.type === 'booking.cancelled'); i++) {
          await sleep(100);
        }
        const event = lines.find((l) => l.type === 'booking.cancelled');
        expect(event, JSON.stringify(lines)).to.include({
          bookingId: made.body.booking.id,
          deviceId,
          udid: 'p1',
        });
        expect(lines.some((l) => l.type === 'booking.created')).to.equal(false);
      } finally {
        req.destroy();
      }
    });

    it('refuses a reservation into a booked window with 409 booked', async () => {
      const deviceId = await idOf('p4');
      await call('post', `${V1}/bookings`, alice, { deviceId, ...slot(30 * MIN) }).expect(201);
      const res = await call('post', `/xenon/api/reservation/p4/reserve`, bob, { duration: '2h' });
      expect(res.status, JSON.stringify(res.body)).to.equal(409);
      expect(res.body.error).to.equal('booked');
      expect(res.body.success).to.equal(false);
    });
  },
);
