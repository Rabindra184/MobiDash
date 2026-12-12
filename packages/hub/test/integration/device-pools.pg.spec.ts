/**
 * Device pools, groups and selection by model, manufacturer and capability (XEN-103, ADR-0020),
 * against a real Postgres. Skipped unless XENON_TEST_DATABASE_URL is set (see
 * lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import type { Principal } from '../../src/auth/principal';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { UserService } from '../../src/auth/UserService';
import { DeviceSetError, DeviceSetService } from '../../src/device/DeviceSetService';
import { PoolAccessError, SelectorError } from '../../src/device/selection';
import { LeaseService } from '../../src/lease/LeaseService';
import {
  ReservationManager,
  ReservationOwnerError,
} from '../../src/reservation/ReservationManager';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER = 'org_other';
const ALL_ANDROID = [
  'stream.open',
  'screen.input',
  'session.recording',
  'device.screenshot',
  'app.install',
  'app.uninstall',
  'app.launch',
  'app.terminate',
  'device.cleanup',
  'automation.start',
];

function principal(id: string, type: Principal['actor']['type'] = 'user'): Principal {
  return {
    orgId: ORG,
    actor: { type, id },
    role: 'engineer',
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Device pools, groups and selection (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let leases: LeaseService;
    let sets: DeviceSetService;
    let sessions: LeasedSessionService;
    let reservations: ReservationManager;
    let alice: Principal;
    let bob: Principal;

    before(async () => {
      testDb = createTestDb('device_pools_test');
      db = testDb.db;
      await db.organization.upsert({
        where: { id: OTHER },
        create: { id: OTHER, name: 'Other', slug: 'other' },
        update: {},
      });
      for (const name of ['alice', 'bob']) {
        const user = await db.user.create({ data: { email: `${name}@example.com`, name } });
        await db.membership.create({
          data: { userId: user.id, organizationId: ORG, role: 'engineer' },
        });
        if (name === 'alice') alice = principal(user.id);
        else bob = principal(user.id);
      }
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    async function device(
      udid: string,
      facts: {
        platform?: string;
        model?: string;
        manufacturer?: string;
        capabilities?: string[] | null;
        host?: string;
        orgId?: string;
      } = {},
    ) {
      return db.device.create({
        data: {
          udid,
          host: facts.host ?? 'mac-1',
          nodeId: 'node-1',
          name: udid,
          platform: facts.platform ?? 'android',
          sdk: '17',
          model: facts.model ?? null,
          manufacturer: facts.manufacturer ?? null,
          reportedCapabilities:
            facts.capabilities === null ? null : JSON.stringify(facts.capabilities ?? ALL_ANDROID),
          organizationId: facts.orgId ?? ORG,
          lifecycleState: DeviceState.AVAILABLE,
          connectionState: 'CONNECTED',
        },
      });
    }

    beforeEach(async () => {
      await db.devicePool.deleteMany();
      await db.deviceGroup.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await device('pixel', { model: 'Pixel 9 Pro XL', manufacturer: 'Google' });
      await device('pooled-pixel', { model: 'Pixel 9 Pro XL', manufacturer: 'Google' });
      await device('galaxy', { model: 'SM-G965F', manufacturer: 'samsung' });
      // An older Node: what it can do is unknown.
      await device('iphone', {
        platform: 'ios',
        model: 'iPhone18,2',
        manufacturer: 'Apple',
        capabilities: null,
      });
      leases = new LeaseService(db);
      sets = new DeviceSetService(db);
      sessions = new LeasedSessionService({
        leases,
        queue: new SessionQueue(db),
        selection: sets,
        maxGrantAttempts: 1,
        gateway: { sendCommand: async () => ({}) },
      });
      reservations = new ReservationManager(leases, db);
      await sets.create(ORG, 'pool', {
        name: 'payments',
        devices: ['pooled-pixel'],
        members: [{ type: 'user', id: alice.actor.id }],
      });
    });

    /** Every device free and clean again, whatever the last session left. */
    async function freeAll() {
      await db.deviceLease.deleteMany();
      await db.device.updateMany({
        data: { lifecycleState: DeviceState.AVAILABLE, cleanupId: null },
      });
    }

    async function udidOf(p: Principal, caps: Record<string, unknown>): Promise<string | null> {
      const outcome: any = await sessions.create(p, caps);
      return outcome.status === 'ALLOCATED' ? outcome.device.udid : null;
    }

    async function refusal<T extends Error>(
      p: Promise<unknown>,
      type: new (...a: any[]) => T,
    ): Promise<T> {
      try {
        await p;
      } catch (err) {
        if (err instanceof type) return err;
        throw err;
      }
      throw new Error(`expected ${type.name}`);
    }

    it('matches model and manufacturer whatever their case', async () => {
      expect(await udidOf(bob, { 'xenon:model': 'sm-g965f' })).to.equal('galaxy');
      expect(await udidOf(bob, { 'xenon:manufacturer': 'GOOGLE' })).to.equal('pixel');
      // The only other Google device is pooled, and bob is not on the pool.
      expect(await udidOf(bob, { 'xenon:manufacturer': 'google' })).to.equal(null);
      expect(await udidOf(bob, { 'xenon:manufacturer': 'apple', platformName: 'iOS' })).to.equal(
        'iphone',
      );
    });

    it('matches capabilities only on devices whose Node reported them', async () => {
      expect(
        await udidOf(bob, { platformName: 'Android', 'xenon:capabilities': ['device.screenshot'] }),
      ).to.be.oneOf(['pixel', 'galaxy']);
      // The iPhone's list is unknown: it never matches a request that names a capability.
      expect(
        await udidOf(bob, { platformName: 'iOS', 'xenon:capabilities': ['app.install'] }),
      ).to.equal(null);
      expect(await udidOf(bob, { platformName: 'iOS' })).to.equal('iphone');
    });

    it('matches an OS version range by number, not by text', async () => {
      await db.device.update({
        where: { udid_host: { udid: 'pixel', host: 'mac-1' } },
        data: { sdk: '17.10' },
      });
      await db.device.update({
        where: { udid_host: { udid: 'galaxy', host: 'mac-1' } },
        data: { sdk: '17.9.1' },
      });
      await db.device.update({
        where: { udid_host: { udid: 'iphone', host: 'mac-1' } },
        data: { sdk: 'unknown' },
      });
      // As text "17.10" sorts before "17.9"; as numbers it is the newer one.
      expect(await udidOf(bob, { 'xenon:minVersion': '17.10' })).to.equal('pixel');
      await freeAll();
      expect(await udidOf(bob, { 'xenon:maxVersion': '17.9' })).to.equal('galaxy');
      await freeAll();
      // An upper bound of 17 admits every 17.x, and a lower bound of 17.0 a phone saying "17".
      const all17 = new Set([
        await udidOf(bob, { 'xenon:maxVersion': 17, 'xenon:minVersion': '17.0' }),
        await udidOf(bob, { 'xenon:maxVersion': 17, 'xenon:minVersion': '17.0' }),
      ]);
      expect(all17).to.deep.equal(new Set(['pixel', 'galaxy']));
      await freeAll();
      expect(await udidOf(bob, { 'xenon:minVersion': '18' })).to.equal(null);
      // A device whose version is not a number matches no range.
      expect(await udidOf(bob, { platformName: 'iOS', 'xenon:minVersion': '1' })).to.equal(null);
      const err = await refusal(
        sessions.create(bob, { 'xenon:minVersion': 'latest' }),
        SelectorError,
      );
      expect(err.message).to.match(/xenon:minVersion/);
    });

    it('takes any one of several named devices, and the others after it', async () => {
      const wanted = { 'xenon:udids': ['galaxy', 'iphone', 'pooled-pixel'] };
      const got = [await udidOf(bob, wanted), await udidOf(bob, wanted), await udidOf(bob, wanted)];
      // The pooled one stays out of bob's reach, named or not.
      expect(new Set(got)).to.deep.equal(new Set(['galaxy', 'iphone', null]));
    });

    it('limits a request to one Node, by name, id or a part of its address', async () => {
      await db.node.create({
        data: { id: 'node-1', name: 'Mac-Lab-1', host: '10.0.0.5', organizationId: ORG },
      });
      await db.node.create({
        data: { id: 'node-2', name: 'mac-lab-12', host: '10.0.0.12', organizationId: ORG },
      });
      await db.device.update({
        where: { udid_host: { udid: 'galaxy', host: 'mac-1' } },
        data: { nodeId: 'node-2' },
      });
      try {
        expect(await udidOf(bob, { 'xenon:node': 'MAC-LAB-12' })).to.equal('galaxy');
        expect(await udidOf(bob, { 'xenon:node': 'mac-lab-12' })).to.equal(null);
        expect(await udidOf(bob, { 'xenon:node': 'node-1', platformName: 'iOS' })).to.equal(
          'iphone',
        );
        // The request left waiting for mac-lab-12 would take the galaxy as soon as it is free.
        await db.sessionRequest.deleteMany();
        await freeAll();
        // An exact name never reaches a Node whose name merely starts the same.
        expect(await udidOf(bob, { 'xenon:node': 'mac-lab' })).to.equal(null);
        expect(await udidOf(bob, { 'xenon:nodeHost': '0.0.12' })).to.equal('galaxy');
        expect(await udidOf(bob, { 'xenon:nodeHost': 'nowhere' })).to.equal(null);
      } finally {
        await db.node.deleteMany();
      }
    });

    it('tells an iPhone from an iPad by its model, and claims nothing about other makers', async () => {
      await device('ipad', { platform: 'ios', model: 'iPad16,3', manufacturer: 'Apple' });
      expect(await udidOf(bob, { 'xenon:deviceClass': 'tablet' })).to.equal('ipad');
      expect(await udidOf(bob, { 'xenon:deviceClass': 'phone' })).to.equal('iphone');
      // Nothing an Android phone reports says which it is.
      expect(await udidOf(bob, { 'xenon:deviceClass': 'phone' })).to.equal(null);
      const err = await refusal(
        sessions.create(bob, { 'xenon:deviceClass': 'watch' }),
        SelectorError,
      );
      expect(err.message).to.match(/phone.*tablet/);
    });

    it('picks a simulator, an emulator or a real device by what the Node reported (ADR-0039)', async () => {
      const sim = await device('sim-1', {
        platform: 'ios',
        model: 'iPhone 16',
        manufacturer: 'Apple',
      });
      await db.device.update({
        where: { id: sim.id },
        data: { deviceType: 'simulator', realDevice: false },
      });
      expect(await udidOf(bob, { platformName: 'iOS', 'xenon:deviceType': 'simulator' })).to.equal(
        'sim-1',
      );
      expect(await udidOf(bob, { platformName: 'iOS', 'xenon:deviceType': 'real' })).to.equal(
        'iphone',
      );
      // Both iOS devices are now taken; no emulator exists.
      expect(await udidOf(bob, { 'xenon:deviceType': 'emulator' })).to.equal(null);
      const err = await refusal(
        sessions.create(bob, { 'xenon:deviceType': 'virtual' }),
        SelectorError,
      );
      expect(err.message).to.match(/real.*emulator.*simulator/);
    });

    it('limits a request to a group, and refuses a group that does not exist', async () => {
      await sets.create(ORG, 'group', { name: 'smoke', devices: ['galaxy', 'iphone'] });
      expect(await udidOf(bob, { platformName: 'Android', 'xenon:group': 'smoke' })).to.equal(
        'galaxy',
      );
      // Its only Android device is taken now.
      expect(await udidOf(bob, { platformName: 'Android', 'xenon:group': 'smoke' })).to.equal(null);
      const err = await refusal(sessions.create(bob, { 'xenon:group': 'nightly' }), SelectorError);
      expect(err.message).to.match(/unknown device group/);
    });

    it('never grants a pooled device to someone off the pool, not even by udid', async () => {
      expect(await udidOf(bob, { 'appium:udid': 'pooled-pixel' })).to.equal(null);
      const err = await refusal(
        sessions.create(bob, { 'xenon:pool': 'payments' }),
        PoolAccessError,
      );
      expect(err.message).to.match(/not a member/);
      expect(await refusal(sessions.create(bob, { 'xenon:pool': 'nope' }), SelectorError)).to.be.an(
        'error',
      );
    });

    it('gives a member the shared devices first, then the pool, and the pool on request', async () => {
      expect(await udidOf(alice, { 'xenon:pool': 'payments' })).to.equal('pooled-pixel');
      await db.deviceLease.deleteMany();
      await freeAll();
      const google = { 'xenon:manufacturer': 'Google' };
      expect(await udidOf(alice, google)).to.equal('pixel');
      expect(await udidOf(alice, google)).to.equal('pooled-pixel');
    });

    it('serves a waiting request once its creator joins the pool, and stops when they leave', async () => {
      const waiting: any = await sessions.create(bob, { 'appium:udid': 'pooled-pixel' });
      expect(waiting.status).to.equal('QUEUED');
      const [pool] = await sets.list(ORG, 'pool');
      await sets.update(ORG, 'pool', pool.id, {
        members: [
          { type: 'user', id: alice.actor.id },
          { type: 'user', id: bob.actor.id },
        ],
      });
      await sessions.dispatch();
      expect(((await sessions.get(waiting.sessionId, ORG)) as any).status).to.equal('ALLOCATED');

      // Bob, still a member, waits behind his own session; then he is taken off the pool.
      const again: any = await sessions.create(bob, { 'xenon:pool': 'payments' });
      expect(again.status).to.equal('QUEUED');
      await sets.update(ORG, 'pool', pool.id, { members: [{ type: 'user', id: alice.actor.id }] });
      await sessions.end(waiting.sessionId, ORG);
      await freeAll();
      await sessions.dispatch();
      expect(((await sessions.get(again.sessionId, ORG)) as any).status).to.equal('QUEUED');
    });

    it('keeps a device pooled when it comes back under another host', async () => {
      await db.device.deleteMany({ where: { udid: 'pooled-pixel' } });
      await device('pooled-pixel', { host: 'mac-2' });
      expect(await udidOf(bob, { 'appium:udid': 'pooled-pixel' })).to.equal(null);
      expect(await udidOf(alice, { 'appium:udid': 'pooled-pixel' })).to.equal('pooled-pixel');
    });

    it('reserves a pooled device only for a member', async () => {
      const err = await refusal(
        reservations.reserve(ORG, 'pooled-pixel', bob.actor.id, '1h', undefined, 'user'),
        ReservationOwnerError,
      );
      expect(err.message).to.match(/pool payments/);
      const held = await reservations.reserve(
        ORG,
        'pooled-pixel',
        alice.actor.id,
        '1h',
        undefined,
        'user',
      );
      expect(held.reservedBy).to.equal(alice.actor.id);
    });

    it('does not extend a reservation once the device is pooled without its holder', async () => {
      await reservations.reserve(ORG, 'galaxy', bob.actor.id, '1h', undefined, 'user');
      await sets.create(ORG, 'pool', {
        name: 'qa',
        devices: ['galaxy'],
        members: [{ type: 'user', id: alice.actor.id }],
      });
      const err = await refusal(
        reservations.reserve(ORG, 'galaxy', bob.actor.id, '2h', undefined, 'user'),
        ReservationOwnerError,
      );
      expect(err.message).to.match(/pool qa/);
      // Held until it runs out, but never usable by bob meanwhile.
      expect(await udidOf(bob, { 'appium:udid': 'galaxy' })).to.equal(null);
    });

    it('takes someone off every pool of an organisation they are removed from', async () => {
      const carol = await db.user.create({ data: { email: 'carol@example.com', name: 'carol' } });
      await db.membership.create({
        data: { userId: carol.id, organizationId: ORG, role: 'engineer' },
      });
      const [pool] = await sets.list(ORG, 'pool');
      await sets.update(ORG, 'pool', pool.id, {
        members: [
          { type: 'user', id: alice.actor.id },
          { type: 'user', id: carol.id },
        ],
      });
      await new UserService(db).removeMembership(ORG, carol.id);
      expect((await sets.get(ORG, 'pool', pool.id))!.members).to.deep.equal([
        { type: 'user', id: alice.actor.id },
      ]);
    });

    it('refuses malformed selectors at create even without a selection check', async () => {
      const bare = new LeasedSessionService({
        leases,
        queue: new SessionQueue(db),
        gateway: { sendCommand: async () => ({}) },
      });
      await refusal(bare.create(bob, { 'xenon:tags': 'lab' }), SelectorError);
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    it('refuses malformed selectors before anything is queued', async () => {
      for (const caps of [
        { 'xenon:tags': 'lab' },
        { 'xenon:capabilities': 'device.screenshot' },
        { 'xenon:capabilities': [1] },
        { 'xenon:model': 7 },
        { 'xenon:pool': '' },
      ]) {
        await refusal(sessions.create(bob, caps), SelectorError);
      }
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    it('fails a stored request whose selectors are malformed instead of matching any device', async () => {
      await new SessionQueue(db).enqueue({
        id: 'old-request',
        organizationId: ORG,
        createdBy: bob.actor,
        capabilities: { 'xenon:tags': 'lab' },
        leaseTtlMs: 60_000,
        queueTimeoutMs: 60_000,
      });
      await sessions.dispatch();
      const outcome: any = await sessions.get('old-request', ORG);
      expect(outcome.status).to.equal('FAILED');
      expect(outcome.reason).to.match(/xenon:tags/);
    });

    it('grants one pooled device to one of two members asking at once', async () => {
      const [pool] = await sets.list(ORG, 'pool');
      await sets.update(ORG, 'pool', pool.id, {
        members: [
          { type: 'user', id: alice.actor.id },
          { type: 'user', id: bob.actor.id },
        ],
      });
      const got = await Promise.all([
        leases.acquire({
          owner: { type: 'session', id: 'a' },
          organizationId: ORG,
          ttlMs: 60_000,
          pool: 'payments',
          creator: alice.actor,
        }),
        leases.acquire({
          owner: { type: 'session', id: 'b' },
          organizationId: ORG,
          ttlMs: 60_000,
          pool: 'payments',
          creator: bob.actor,
        }),
      ]);
      expect(got.filter(Boolean).map((g) => g!.device.udid)).to.deep.equal(['pooled-pixel']);
    });

    describe('managing pools and groups', () => {
      async function setError(p: Promise<unknown>): Promise<DeviceSetError> {
        return refusal(p, DeviceSetError);
      }

      it('refuses a device already in another pool, an unknown device and an unknown member', async () => {
        const taken = await setError(
          sets.create(ORG, 'pool', { name: 'qa', devices: ['pooled-pixel', 'galaxy'] }),
        );
        expect([taken.status, taken.code, taken.extra.devices]).to.deep.equal([
          409,
          'device_in_another_pool',
          ['pooled-pixel'],
        ]);
        const unknown = await setError(sets.create(ORG, 'pool', { name: 'qa', devices: ['nope'] }));
        expect([unknown.status, unknown.code]).to.deep.equal([400, 'unknown_device']);
        const stranger = await setError(
          sets.create(ORG, 'pool', { name: 'qa', members: [{ type: 'user', id: 'nobody' }] }),
        );
        expect([stranger.status, stranger.code]).to.deep.equal([400, 'unknown_member']);
        // A device may be in many groups.
        await sets.create(ORG, 'group', { name: 'a', devices: ['pooled-pixel'] });
        await sets.create(ORG, 'group', { name: 'b', devices: ['pooled-pixel'] });
        const names = await sets.membershipOf(ORG, ['pooled-pixel']);
        expect(names.get('pooled-pixel')).to.deep.equal({ pool: 'payments', groups: ['a', 'b'] });
      });

      it('takes a name once per organisation and hides one organisation from another', async () => {
        const taken = await setError(sets.create(ORG, 'pool', { name: 'payments' }));
        expect([taken.status, taken.code]).to.deep.equal([409, 'name_taken']);
        await device('other-phone', { orgId: OTHER });
        const theirs = await sets.create(OTHER, 'pool', {
          name: 'payments',
          devices: ['other-phone'],
        });
        expect(await sets.get(ORG, 'pool', theirs.id)).to.equal(null);
        expect(await sets.update(ORG, 'pool', theirs.id, { name: 'x' })).to.equal(null);
        expect(await sets.delete(ORG, 'pool', theirs.id)).to.equal(false);
        // Another organisation's udid is unknown here.
        const unknown = await setError(
          sets.create(ORG, 'group', { name: 'g', devices: ['other-phone'] }),
        );
        expect(unknown.code).to.equal('unknown_device');
        expect((await sets.list(ORG, 'pool')).map((p) => p.name)).to.deep.equal(['payments']);
      });

      it("frees a deleted pool's devices for everyone", async () => {
        const [pool] = await sets.list(ORG, 'pool');
        expect(await sets.delete(ORG, 'pool', pool.id)).to.equal(true);
        expect(await udidOf(bob, { 'appium:udid': 'pooled-pixel' })).to.equal('pooled-pixel');
      });
    });
  },
);
