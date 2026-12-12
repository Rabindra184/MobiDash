/**
 * Maintenance and quarantine on the device state machine, against a real Postgres. Skipped
 * unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { targetOf } from '../support/deviceTarget';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { DeviceState } from '@xenon-device-management/core';
import {
  DeviceAdminService,
  DeviceNotFoundError,
  DeviceStateConflictError,
} from '../../src/device/DeviceAdminService';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { CommandError } from '../../src/node-gateway/NodeGateway';
import type { CommandErrorCode } from '../../src/node-gateway/NodeGateway';
import { makeV1DeviceRouter } from '../../src/routers/v1-device.router';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

const ANDROID = { platformName: 'Android' };
const NODE = { id: 'node-1', name: 'mac-1' };
const reported = (udid: string) => ({
  udid,
  platform: 'android' as const,
  os_version: '14',
  ready: true,
});

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Device maintenance and quarantine (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let admin: DeviceAdminService;
    let leases: LeaseService;
    let registry: DeviceRegistry;

    const device = (udid: string) => db.device.findFirst({ where: { udid } });
    const stateOf = async (udid: string): Promise<string> => (await device(udid)).lifecycleState;
    const lease = (udid: string) =>
      leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: `s-${udid}` },
        ttlMs: 60_000,
        udid,
      });

    async function error(promise: Promise<unknown>): Promise<any> {
      return promise.then(
        () => undefined,
        (e) => e,
      );
    }

    /** A session service whose Node answers every grant with the given outcome. */
    function sessionsWhereNode(outcome: () => CommandErrorCode | 'ok') {
      return new LeasedSessionService({
        leases,
        queue: new SessionQueue(db),
        deviceAdmin: admin,
        maxGrantAttempts: 10,
        gateway: {
          sendCommand: async () => {
            const result = outcome();
            if (result !== 'ok') throw new CommandError(result, `simulated ${result}`);
            return {};
          },
        },
      });
    }

    before(() => {
      testDb = createTestDb('device_admin_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      admin = new DeviceAdminService(db);
      leases = new LeaseService(db);
      registry = new DeviceRegistry(db);
      await registry.reconcile(NODE, [reported('a'), reported('b')]);
    });

    describe('organisation', () => {
      const ORG_B = 'org_b';

      it("does not find another organisation's device, even under the same udid", async () => {
        await db.organization.upsert({
          where: { id: ORG_B },
          create: { id: ORG_B, name: 'Org B', slug: 'org-b' },
          update: {},
        });
        await db.device.create({
          data: {
            udid: 'a',
            host: 'mac-b',
            nodeId: 'node-b',
            platform: 'android',
            sdk: '14',
            reportedReady: true,
            connectionState: 'CONNECTED',
            organizationId: ORG_B,
            lifecycleState: DeviceState.AVAILABLE,
          },
        });
        const at = async (host: string) =>
          (await db.device.findUnique({ where: { udid_host: { udid: 'a', host } } }))
            .lifecycleState;

        for (const attempt of [
          admin.enterMaintenance(ORG_B, await targetOf(db, ORG_B, 'b')),
          admin.exitMaintenance(ORG_B, await targetOf(db, ORG_B, 'b')),
          admin.quarantine(ORG_B, await targetOf(db, ORG_B, 'b'), 'not mine'),
          admin.unquarantine(ORG_B, await targetOf(db, ORG_B, 'b')),
        ]) {
          expect(await error(attempt)).to.be.instanceOf(DeviceNotFoundError);
        }
        expect(await stateOf('b')).to.equal(DeviceState.AVAILABLE);

        // The same udid changes only the caller's own device.
        expect(await admin.enterMaintenance(ORG_B, await targetOf(db, ORG_B, 'a'))).to.equal(
          DeviceState.MAINTENANCE,
        );
        expect(await at('mac-b')).to.equal(DeviceState.MAINTENANCE);
        expect(await at('mac-1')).to.equal(DeviceState.AVAILABLE);
        expect(await admin.enterMaintenance(ORG, await targetOf(db, ORG, 'a'))).to.equal(
          DeviceState.MAINTENANCE,
        );
        expect(await admin.exitMaintenance(ORG_B, await targetOf(db, ORG_B, 'a'))).to.equal(
          DeviceState.AVAILABLE,
        );
        expect(await at('mac-1')).to.equal(DeviceState.MAINTENANCE);
      });
    });

    describe('maintenance', () => {
      it('a blocked device is never leased, and unblocking returns it to service', async () => {
        expect(
          await admin.enterMaintenance(ORG, await targetOf(db, ORG, 'a'), 'cracked screen'),
        ).to.equal(DeviceState.MAINTENANCE);
        expect(await device('a')).to.include({
          lifecycleState: 'MAINTENANCE',
          stateReason: 'cracked screen',
        });
        expect(await lease('a')).to.equal(null);

        expect(await admin.exitMaintenance(ORG, await targetOf(db, ORG, 'a'))).to.equal(
          DeviceState.AVAILABLE,
        );
        expect(await device('a')).to.include({
          lifecycleState: 'AVAILABLE',
          stateReason: null,
        });
        expect((await lease('a'))!.device.udid).to.equal('a');
      });

      it('is refused while the device is leased or reserved, and for an unknown device', async () => {
        await lease('a');
        const leased = await error(admin.enterMaintenance(ORG, await targetOf(db, ORG, 'a')));
        expect(leased).to.be.instanceOf(DeviceStateConflictError);
        expect(leased.message).to.equal('Device a is leased; cannot enter maintenance');

        await leases.reserve({
          organizationId: ORG,
          udid: 'b',
          reservedBy: 'alice',
          ttlMs: 60_000,
        });
        expect(
          await error(admin.enterMaintenance(ORG, await targetOf(db, ORG, 'b'))),
        ).to.be.instanceOf(DeviceStateConflictError);
        expect(
          await error(admin.enterMaintenance(ORG, await targetOf(db, ORG, 'zzz'))),
        ).to.be.instanceOf(DeviceNotFoundError);
        expect(
          await error(admin.exitMaintenance(ORG, await targetOf(db, ORG, 'a'))),
        ).to.be.instanceOf(DeviceStateConflictError);
      });

      it('survives inventory snapshots and a Node outage', async () => {
        await admin.enterMaintenance(ORG, await targetOf(db, ORG, 'a'));
        await registry.reconcile(NODE, [reported('a'), reported('b')]);
        expect(await stateOf('a')).to.equal(DeviceState.MAINTENANCE);
        await registry.markNodeDisconnected(NODE.id);
        expect(await stateOf('a')).to.equal(DeviceState.MAINTENANCE);
        expect(await stateOf('b')).to.equal(DeviceState.AVAILABLE);
        expect((await device('b')).connectionState).to.equal('DISCONNECTED');
      });

      it('a device unblocked while unplugged waits until its Node reports it', async () => {
        await admin.enterMaintenance(ORG, await targetOf(db, ORG, 'a'));
        await registry.reconcile(NODE, [reported('b')]);
        expect(await admin.exitMaintenance(ORG, await targetOf(db, ORG, 'a'))).to.equal(
          DeviceState.AVAILABLE,
        );
        expect((await device('a')).connectionState).to.equal('DISCONNECTED');
        expect(await lease('a')).to.equal(null);
        await registry.reconcile(NODE, [reported('a'), reported('b')]);
        expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
      });

      it('an unplugged device can be put in maintenance', async () => {
        await registry.reconcile(NODE, [reported('b')]);
        expect((await device('a')).connectionState).to.equal('DISCONNECTED');
        expect(await admin.enterMaintenance(ORG, await targetOf(db, ORG, 'a'))).to.equal(
          DeviceState.MAINTENANCE,
        );
      });
    });

    describe('quarantine', () => {
      it('an operator can quarantine a device and release it', async () => {
        await admin.quarantine(ORG, await targetOf(db, ORG, 'a'), 'keeps rebooting');
        expect(await device('a')).to.include({
          lifecycleState: 'QUARANTINED',
          stateReason: 'keeps rebooting',
        });
        expect(await lease('a')).to.equal(null);
        await registry.reconcile(NODE, [reported('a'), reported('b')]);
        expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);

        expect(await admin.unquarantine(ORG, await targetOf(db, ORG, 'a'))).to.equal(
          DeviceState.AVAILABLE,
        );
        expect(await device('a')).to.include({ stateReason: null, grantFailures: 0 });
      });

      it('quarantines a device after three grants in a row fail on the device', async () => {
        await admin.enterMaintenance(ORG, await targetOf(db, ORG, 'b')); // leave only the faulty device in the pool
        const sessions = sessionsWhereNode(() => 'failed');
        const waiting = await sessions.create(ME, ANDROID);
        expect((await device('a')).grantFailures).to.equal(1);
        await sessions.dispatch();
        expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
        await sessions.dispatch();

        const quarantined = await device('a');
        expect(quarantined.lifecycleState).to.equal('QUARANTINED');
        expect(quarantined.stateReason).to.match(/^quarantined after 3 failed grants: /);
        expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);

        // With the faulty device out of the pool the request simply waits for another one.
        await sessions.dispatch();
        expect((await sessions.get(waiting.sessionId, ORG))!.status).to.equal('QUEUED');
        expect(
          (await db.sessionRequest.findUnique({ where: { id: waiting.sessionId } })).attempts,
        ).to.equal(3);
      });

      it('moves a request on to a healthy device once the faulty one is quarantined', async () => {
        let calls = 0;
        // Device "a" is tried first (same age, lower udid) and always fails; "b" works.
        const sessions = sessionsWhereNode(() => (++calls <= 3 ? 'failed' : 'ok'));
        await db.device.updateMany({ where: { udid: 'b' }, data: { lastLeasedAt: new Date() } });
        const request = await sessions.create(ME, { ...ANDROID, 'appium:udid': 'a' });
        await sessions.dispatch();
        await sessions.dispatch();
        expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
        expect((await sessions.get(request.sessionId, ORG))!.status).to.equal('QUEUED');

        const other = await sessions.create(ME, ANDROID);
        expect(other.status).to.equal('ALLOCATED');
        expect((other as any).device.udid).to.equal('b');
      });

      it('does not blame the device when its Node is unreachable or silent', async () => {
        for (const code of ['not_acknowledged', 'timeout', 'node_offline', 'rejected'] as const) {
          const sessions = sessionsWhereNode(() => code);
          await sessions.create(ME, { ...ANDROID, 'appium:udid': 'a' });
          await sessions.dispatch();
          await sessions.dispatch();
          await sessions.dispatch();
        }
        expect(await device('a')).to.include({ lifecycleState: 'AVAILABLE', grantFailures: 0 });
      });

      it('a successful grant clears earlier failures', async () => {
        let calls = 0;
        const sessions = sessionsWhereNode(() => (++calls <= 2 ? 'failed' : 'ok'));
        const request = await sessions.create(ME, { ...ANDROID, 'appium:udid': 'a' });
        await sessions.dispatch();
        expect((await device('a')).grantFailures).to.equal(2);
        await sessions.dispatch();
        expect((await sessions.get(request.sessionId, ORG))!.status).to.equal('ALLOCATED');
        expect(await device('a')).to.include({ lifecycleState: 'LEASED', grantFailures: 0 });
      });
    });

    it('REST: /xenon/api/v1/devices block, quarantine and tags', async () => {
      const app = express();
      app.use(express.json());
      // The Hub's auth middleware sets the caller; here it is always the default organisation.
      app.use((req, _res, next) => {
        req.principal = {
          orgId: ORG,
          actor: { type: 'user', id: 'tester' },
          role: 'org_admin',
          platformAdmin: false,
          scopes: 'all',
          via: 'key',
        };
        next();
      });
      app.use(
        '/xenon/api/v1/devices',
        makeV1DeviceRouter(db, { isConnected: () => true }, undefined, {
          admin: new DeviceAdminService(db),
        }),
      );
      const server = await listenLocal(app);
      // The v1 routes name a device by its id.
      const ids: Record<string, string> = { zzz: 'no-such-device' };
      for (const udid of ['a', 'b']) ids[udid] = (await device(udid)).id;
      const url = (path: string) => {
        const [udid, action] = path.split('/');
        return `/xenon/api/v1/devices/${ids[udid]}/${action}`;
      };
      const post = (path: string, body: object = {}) => request(server).post(url(path)).send(body);

      await post('a/block', { reason: 'battery swap' }).expect(200);
      expect(await device('a')).to.include({
        lifecycleState: 'MAINTENANCE',
        stateReason: 'battery swap',
      });
      await post('a/unblock').expect(200);
      expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
      await post('zzz/block').expect(404);

      await lease('b');
      const conflict = await post('b/block').expect(409);
      expect(conflict.body).to.deep.equal({
        error: 'conflict',
        message: 'Device b is leased; cannot enter maintenance',
      });
      await post('b/quarantine', { reason: 'flaky' }).expect(409);

      await post('a/quarantine').expect(400);
      await post('a/quarantine', { reason: 'flaky usb' }).expect(200);
      expect(await stateOf('a')).to.equal(DeviceState.QUARANTINED);
      await post('a/unblock').expect(409);
      await post('a/unquarantine').expect(200);
      expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);

      await request(server)
        .put(url('a/tags'))
        .send({ tags: ['smoke'] })
        .expect(200);
      expect((await request(server).get(url('a/tags')).expect(200)).body.tags).to.deep.equal([
        'smoke',
      ]);
    });
  },
);
